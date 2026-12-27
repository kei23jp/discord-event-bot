"""Discord-only guild event management. No member or message content intent."""
import argparse
import asyncio
from pathlib import Path
import os
import sys
from contextlib import contextmanager
from time import time
from uuid import uuid4
import unicodedata

import discord as d
from discord.ext import tasks
from dotenv import dotenv_values
import panels
import records
from invites import event_invite, validate_card
from model import (Notice, Store, STATES, check_request, details, new_event, require, when)
from service import Service
from workspace import Workspace

ROOT = Path(__file__).resolve().parent


def normalize(name):
    return unicodedata.normalize("NFKC", name).replace("−", "-").casefold().strip()


def select_guild(guilds, guild_id, name):
    matches = [g for g in guilds if (g.id == guild_id if guild_id else normalize(g.name) == normalize(name))]
    require(len(matches) == 1, "対象サーバーを一意に特定できません。Botの参加状況とDISCORD_GUILD_IDを確認してください。")
    return matches[0]


def safe_error(err):
    if isinstance(err, Notice):
        return str(err)
    if isinstance(err, d.LoginFailure):
        return "Discord認証に失敗しました。Botのトークンを確認してください。"
    if isinstance(err, d.HTTPException):
        return f"Discord API エラー {err.status} / {err.code}。権限とロールの順序を確認してください。"
    return f"処理に失敗しました（{type(err).__name__}）。"


class EventBot(d.Client):
    """One connection. Each guild has an independent lock, index and UI session."""
    def __init__(self, config, args):
        super().__init__(intents=d.Intents(guilds=True, guild_messages=True), max_messages=None,
                         allowed_mentions=d.AllowedMentions.none())
        self.config, self.args = config, args
        self.sessions = {}
        self.locks = {}
        self.commands = {}
        self.allowed = {int(v) for v in (config.get("DISCORD_GUILD_IDS") or "").split(",") if v.strip()}
        self.failed = False
        self.started = False

    def accepts(self, gid):
        return not self.allowed or gid in self.allowed

    def gate(self, gid):
        return self.locks.setdefault(gid, asyncio.Lock())

    async def on_ready(self):
        try:
            await self.initialize()
        except Exception as exc:
            self.failed = True
            print(safe_error(exc), flush=True)
            await self.close()

    async def initialize(self):
        app = await self.application_info()
        require(not getattr(app, "interactions_endpoint_url", None),
                "Gatewayで受信するためInteractions Endpoint URLを空にしてください。")
        if app.bot_require_code_grant:
            print("OAuth2 Code Grant が有効です。通常の再招待リンクは使用できません。")
        if not getattr(self.args, "multi", False):
            guild = select_guild(self.guilds, int(self.config.get("DISCORD_GUILD_ID") or 0),
                                 self.config.get("DISCORD_GUILD_NAME") or "")
            self.allowed = {guild.id}
            self.permissions(guild)
            if self.args.check:
                print("Discord接続・基本権限を確認しました。", flush=True)
                await self.close()
                return
        self.started = True
        self.sessions.clear()
        self.commands.clear()
        await asyncio.gather(*(self.connect_guild(g) for g in self.guilds if self.accepts(g.id)))
        if not self.clock.is_running():
            self.clock.start()

    def permissions(self, guild):
        require(not guild.unavailable and guild.me, "サーバーが一時的に利用できません。")
        perms = guild.me.guild_permissions
        needed = ("manage_channels", "manage_roles", "view_channel", "read_message_history",
                  "send_messages", "embed_links", "create_public_threads",
                  "create_private_threads", "send_messages_in_threads", "add_reactions")
        missing = [key for key in needed if not getattr(perms, key)]
        if missing:
            print("サーバー設定 → ロールで不足権限を確認してください。", ", ".join(missing), flush=True)
            raise Notice("Botの権限が不足しています。" + "、".join(missing))

    async def register(self, guild):
        # Never bulk-sync or overwrite another feature's command on a shared test app.
        label = "イベント受付を初期設定、またはDiscordの記録から再読み込みします"
        commands = await self.http.get_guild_commands(self.application_id, guild.id)
        existing = next((c for c in commands if c["name"] == "setup" and c["type"] == 1), None)
        if existing:
            require(existing["description"] == label, "既存の /setup と競合するため登録を見送りました。")
        else:
            existing = await self.http.upsert_guild_command(self.application_id, guild.id, {
                "name": "setup", "type": 1, "description": label, "default_member_permissions": "8"})
        self.commands[guild.id] = int(existing["id"])

    def bind(self, ws):
        self.sessions[ws.guild.id] = GuildSession(self, ws)
        print(f'起動完了 [ようこそ] '
              f'https://discord.com/channels/{ws.guild.id}/{ws.base["manage"]} '
              f'イベント {len(ws.store.all("events"))}件', flush=True)
        return self.sessions[ws.guild.id]

    async def connect_guild(self, guild):
        if not self.started or not self.accepts(guild.id) or guild.unavailable:
            return
        async with self.gate(guild.id):
            self.sessions.pop(guild.id, None)
            try:
                await self.register(guild)
            except Exception as exc:
                print(guild.id, "コマンド登録", safe_error(exc), flush=True)
            try:
                self.permissions(guild)
                ws = await records.restore(guild)
                if ws:
                    self.bind(ws)
                else:
                    print(guild.id, "管理者による /setup 待ち", flush=True)
            except Exception as exc:
                print(guild.id, "復元停止", safe_error(exc), flush=True)

    async def on_guild_join(self, guild):
        await self.connect_guild(guild)

    async def on_guild_available(self, guild):
        await self.connect_guild(guild)

    async def on_guild_remove(self, guild):
        async with self.gate(guild.id):
            self.sessions.pop(guild.id, None)
            self.commands.pop(guild.id, None)
        self.locks.pop(guild.id, None)

    async def setup_request(self, i, choice=None):
        await i.response.defer(ephemeral=True, thinking=True)
        try:
            require(isinstance(i.user, d.Member) and i.user.guild.id == i.guild_id == i.guild.id
                    and i.user.guild_permissions.administrator,
                    "初期設定はサーバー管理者専用です。")
            guild = i.guild
            async with self.gate(guild.id):
                self.permissions(guild)
                old = self.sessions.get(guild.id)
                if old:
                    old.db.paused = True
                ws = await records.restore(guild)
                if not ws:
                    require(not old and not any(c.name in ("イベント受付｜検証", "イベント運営")
                                                for c in guild.categories),
                            "既存の管理カテゴリがあります。トピックや旧版からの移行を確認してください。")
                    if choice is None:
                        await i.edit_original_response(
                            content="全員が閲覧・申請できる #ようこそ と、運営限定のイベント管理・申請管理・操作履歴を作成します。"
                                    "既存チャンネルの権限は変わりません。",
                            view=panels.buttons(("公開受付を作成", panels.G, "setup_public")))
                        return
                    require(choice is True, "管理者が /setup からやり直してください。")
                    cfg = {} if self.args.multi else self.config
                    ws = Workspace(guild, Store(), int(cfg.get("DISCORD_ADMIN_ROLE_ID") or 0) or None)
                    await ws.setup(self.config.get("DISCORD_PRIVACY_URL"))
                    await ws.verify_setup()
                    await ws.mark()
                self.bind(ws)
                await i.edit_original_response(content=f'設定を確認しました。<#{ws.base["manage"]}> を開いてください。')
        except Exception as exc:
            await i.edit_original_response(content=safe_error(exc))

    async def on_interaction(self, i):
        if not i.guild_id or not self.accepts(i.guild_id):
            return
        if i.type == d.InteractionType.application_command:
            if i.data.get("name") == "setup" and int(i.data["id"]) == self.commands.get(i.guild_id):
                await self.setup_request(i)
            return
        if i.type != d.InteractionType.component or not i.message or i.message.author.id != self.user.id:
            return
        cid = i.data.get("custom_id", "")
        if not cid.startswith(panels.PREFIX):
            return
        if cid == panels.PREFIX + "setup_public" and i.guild_id in self.commands:
            return await self.setup_request(i, True)
        session = self.sessions.get(i.guild_id)
        if session:
            await session.on_interaction(i)
        else:
            await i.response.send_message("受付は停止中です。管理者は /setup で状態を確認してください。", ephemeral=True)

    async def deleted(self, gid, ids):
        session = self.sessions.get(gid)
        if not session or session.db.paused:
            return
        ws = session.workspace
        protected = {ws.base["panel"]}
        for e in session.db.all("events"):
            protected.add(e["resources"].get("dashboard"))
            if e["phase"] != "archived":
                protected.update(a["message"] for a in session.db.applicants(e))
        if protected.intersection(ids):
            session.db.paused = True
            print(gid, "管理記録の削除を検出。受付停止", flush=True)
            await ws.home("manage").send("管理記録の削除を検出しました。受付を停止します。管理者は /setup で確認してください。")

    async def on_raw_message_delete(self, payload):
        await self.deleted(payload.guild_id, {payload.message_id})

    async def on_raw_bulk_message_delete(self, payload):
        await self.deleted(payload.guild_id, payload.message_ids)

    @tasks.loop(seconds=10)
    async def clock(self):
        await self.wait_until_ready()
        await asyncio.gather(*(s.tick() for s in list(self.sessions.values())))


class GuildSession:
    def __init__(self, client, ws):
        self.client, self.workspace = client, ws
        self.svc, self.db = Service(ws), ws.store
        self.config = client.config
        self.lock = client.gate(ws.guild.id)
        self.drafts = {}
        self.last_invite = 0
        self.support_cooldown = {}

    def check(self):
        guild = self.workspace.guild
        require(self.client.sessions.get(guild.id) is self and not guild.unavailable,
                "受付が更新されました。もう一度操作してください。")
        self.db.check()

    async def tick(self):
        async with self.lock:
            if self.db.paused or self.workspace.guild.unavailable or self.client.sessions.get(self.workspace.guild.id) is not self:
                return
            now = int(time())
            self.drafts = {k:v for k,v in self.drafts.items() if v["expires"] > now}
            for e in self.db.all("events"):
                if self.db.paused:
                    break
                try:
                    await self.svc.tick(e, now)
                except Exception as err:
                    print(self.workspace.guild.id, safe_error(err), flush=True)

    async def on_interaction(self, i):
        if i.type != d.InteractionType.component or not self.workspace:
            return
        cid = i.data.get("custom_id", "")
        if not cid.startswith(panels.PREFIX) or i.guild_id != self.workspace.guild.id:
            return
        if not i.message or i.message.author.id != self.client.user.id:
            return
        ws = self.workspace
        parts = cid[len(panels.PREFIX):].split(":")
        if i.channel_id == ws.base["lobby"]:
            if parts[0] in ("apply", "status", "cancel"):
                event = self.db.get("events", parts[1]) if len(parts) == 2 else None
                if not event or i.message.id != event["resources"].get("entry"):
                    await i.response.send_message("最新のイベント案内から操作してください。", ephemeral=True)
                    return
            elif parts[0] not in ("privacy", "contact", "withdraw"):
                return
        elif i.channel_id not in {ws.base["manage"], ws.base["review"]}:
            return
        await self.handle(i, parts)

    def form_callback(self, parts):
        async def submit(i, values):
            await self.handle(i, parts, values)
        return submit

    async def handle(self, i, parts, values=None):
        try:
            self.check()
            require(i.guild_id == self.workspace.guild.id and isinstance(i.user, d.Member) and i.user.guild.id == i.guild_id,
                    "このサーバー内で操作してください。")
            if parts[0] in ("new", "edit", "copy", "modify", "apply", "options", "contact"):
                # Opening a modal must be the first response to the click.
                await self.open_form(i, parts)
                return
            await i.response.defer(ephemeral=True, thinking=True)
            async with self.lock:
                self.check()
                response = await self.dispatch_action(i, parts, values)
            if isinstance(response, str):
                response = dict(content=response)
            await i.edit_original_response(**response)
        except Exception as err:
            msg = safe_error(err)
            if self.db.paused:
                msg += " 管理者は /setup でDiscordの記録を再確認してください。"
            elif not isinstance(err, Notice):
                print(parts[0], msg, flush=True)
                msg += " 管理者は「未完了の処理を再試行」をお試しください。"
            if i.response.is_done():
                await i.edit_original_response(content=msg)
            else:
                await i.response.send_message(msg, ephemeral=True)

    def admin_only(self, i):
        require(self.workspace.is_admin(i.user), "管理者専用の操作です。")

    def draft(self, key, actor):
        draft = self.drafts.get(key)
        require(draft and draft["owner"] == actor and draft["expires"] > time(),
                "プレビューが無効です。作成者が管理画面からやり直してください。")
        return draft

    async def open_form(self, i, parts):
        action, *args = parts
        uid = i.user.id
        if action == "contact":
            form = panels.support_form(self.form_callback(["report"]))
        elif action == "apply":
            e = self.svc.event(args[0])
            require(self.workspace.can_apply(i.user, i.channel_id, e), "対象の受付から申請してください。")
            check_request(e, self.svc.applicant(e, uid), time())
            require(not self.db.full(e), "定員に達しました。")
            form = panels.apply_form(self.form_callback(["submit", e["id"]]))
        else:
            self.admin_only(i)
            e = {}
            if action == "modify":
                e = self.draft(args[0], uid)
                self.drafts.pop(args[0])
            elif args:
                e = self.svc.event(args[0])
            if action == "options":
                form = panels.option_form(e, self.form_callback(["settings", e["id"], str(e["rev"])]))
            else:
                if action == "copy":
                    e = dict(e, date=None, private="")
                meta = [e["id"], str(e["rev"])] if action == "edit" or (
                    action == "modify" and e.get("editing")) else []
                form = panels.event_form(e, self.form_callback(["preview", *meta]))
        await i.response.send_modal(form)

    async def dispatch_action(self, i, parts, values=None):
        action, *args = parts
        uid = i.user.id
        if action == "privacy":
            url = self.config.get("DISCORD_PRIVACY_URL") or ""
            return panels.privacy_notice(url if url.startswith("https://") else None)
        if action == "report":
            require(i.channel_id == self.workspace.base["lobby"] and values[0].strip(),
                    "受付の窓口から内容を入力してください。")
            now = time()
            self.support_cooldown = {k: t for k, t in self.support_cooldown.items() if now - t < 60}
            require(uid not in self.support_cooldown, "送信済みです。次の送信まで1分お待ちください。")
            self.support_cooldown[uid] = now
            card = d.Embed(title="受付への依頼・問題報告", description=d.utils.escape_markdown(values[0]))
            card.add_field(name="送信者", value=f"<@{uid}>（{uid}）")
            await self.workspace.home("review").send(embed=card, allowed_mentions=d.AllowedMentions.none())
            return "運営に送りました。記録の変更や削除は運営が内容を確認してから行います。"
        if action in ("submit", "status", "cancel", "withdraw"):
            return await self.participant(uid, i.user, action, args, values, getattr(i, "channel_id", None))
        self.admin_only(i)
        if action == "preview":
            key = uuid4().hex[:16]
            try:
                fields = details(*values)
            except Notice as error:
                # A modal submission cannot open another modal directly. Keep
                # invalid input separate from publishable event data.
                name, date_input, summary, link, private = values
                self.drafts[key] = dict(owner=uid, expires=time() + 900, name=name,
                                        date_input=date_input, summary=summary, link=link, private=private,
                                        editing=bool(args), id=args[0] if args else None,
                                        rev=int(args[1]) if args else 0)
                return dict(content=f"**入力内容を確認してください**\n{error}\n"
                                    "15分以内なら入力内容を引き継いで修正できます。",
                            view=panels.buttons(("修正する", panels.P, "modify:" + key),
                                                ("中止", panels.S, "discard:" + key)))
            draft = new_event(fields, uid, args[0] if args else None)
            if args:
                draft["rev"] = int(args[1])
                draft["editing"] = True
            draft["expires"] = time() + 900
            self.drafts[key] = draft
            editing = draft.get("editing", False)
            return dict(content="**上段は受付に公開、下段は承認後のみ表示**　確認期限は15分です。",
                        embeds=[panels.overview(draft, preview=True), panels.limited(draft)],
                        view=panels.buttons(("変更を反映" if editing else "作成して受付開始",
                                             panels.G, "publish:" + key),
                                            ("修正", panels.S, "modify:" + key),
                                            ("中止", panels.R, "discard:" + key)))
        if action in ("discard", "publish"):
            draft = self.draft(args[0], uid)
            require(action == "discard" or "date_input" not in draft, "入力内容を修正してから公開してください。")
            self.drafts.pop(args[0])
            if action == "discard":
                return "プレビューを破棄しました。"
            await self.svc.publish(draft, uid)
            return f'「{draft["name"]}」を反映しました。 <#{self.workspace.base["lobby"]}>'
        if action == "repair":
            await self.svc.repair()
            return "未完了の処理を確認しました。"
        e = self.svc.event(args[0])
        if action == "invite":
            return await event_invite(self, i, e)
        if action in ("guide", "recruit"):
            validate_card(self.workspace, i, e)
            destination = f'<#{self.workspace.base["lobby"]}>'
            status = (f'申請期限は <t:{e["deadline"]}:F> です。' if e["deadline"]
                      else "申請期限は未設定です。「定員・締切・通知」で設定してください。")
            if e["phase"] != "open":
                status = "現在は受付を終了しています。"
            return (f"**ツイプラ用の招待を作る**\n1. {destination} で「招待を作成」を開きます。\n"
                    "2. 「招待リンクを編集する」で有効期限を30日、使用回数を無制限にしてリンクを作成します。\n"
                    "3. 招待先が「ようこそ」であることを確認してツイプラに貼ります。\n\n"
                    f"{status} Botは申請だけを締め切ります。早めにリンクも止める場合は「サーバー設定 → 招待」で取り消してください。"
                    "\n参加済みの方は #ようこそ から直接申請できます。")
        if action == "list":
            return panels.roster(e, self.db.applicants(e), int(args[1]))
        require(e["phase"] != "archived" and not e.get("archiving"), "終了したイベントです。")
        if action in ("approve", "hold", "reject", "revoke", "retry"):
            if getattr(i, "message", None):
                current = self.svc.applicant(e, int(args[1]))
                require(i.channel_id == self.workspace.base["review"] and current and
                        current.get("message") == i.message.id, "申請管理の最新カードから操作してください。")
            await self.svc.decide(e, int(args[1]), int(args[2]), action, uid)
            return "申請の処理を反映しました。"
        if action == "settings":
            require(e["rev"] == int(args[1]), "設定が更新されています。開き直してください。")
            cap, deadline, reminder = values
            require(not cap or (cap.isdecimal() and int(cap) >= max(1, self.db.counts(e)[0])),
                    "定員は承認済み人数以上の正の整数を入力してください。")
            require(reminder in ("あり", "なし"), "通知は「あり」か「なし」を指定してください。")
            e.update(capacity=int(cap or 0), deadline=when(deadline) if deadline else 0,
                     reminder=reminder == "あり")
            if e["deadline"] and e["deadline"] <= time():
                e["phase"] = "closed"
        elif action in ("close", "open"):
            if action == "open":
                require(not e["deadline"] or e["deadline"] > time(), "先に申請期限を変更してください。")
            e["phase"] = "closed" if action == "close" else "open"
        elif action == "archive":
            return dict(content=f'「{e["name"]}」の申請を終了し、専用チャンネルを運営限定にしますか？'
                                ' 履歴は残ります。元に戻す操作はありません。',
                        view=panels.buttons(("終了を確定", panels.R, f'end:{e["id"]}:{e["rev"]}')))
        elif action == "end":
            require(int(args[1]) == e["rev"], "イベントが更新されました。開き直してください。")
            require(not any(a["dirty"] for a in self.db.applicants(e)), "未完了の処理を先に再試行してください。")
            e.update(phase="closed", archiving=True)
        else:
            raise Notice("利用できない操作です。")
        await self.svc.change(e, uid, action)
        return "イベントの設定を反映しました。"

    async def participant(self, uid, member, action, args, values, channel_id=None):
        e = self.svc.event(args[0])
        if action == "submit":
            require(self.workspace.can_apply(member, channel_id, e), "対象の受付から申請してください。")
            await self.svc.apply(e, uid, *values)
            return "申請を運営に送りました。審査結果はこのイベントの「状況確認」で確認できます。"
        a = self.svc.applicant(e, uid)
        require(a, "このイベントにはまだ申請していません。")
        if action == "status":
            if e["phase"] == "archived":
                return "このイベントは終了しました。"
            msg = f'{e["name"]} ｜ {STATES[a["state"]]}'
            if a["state"] == "approved":
                msg += f'\n<#{e["resources"]["info"]}> で詳細をご確認ください。'
            return msg
        if action == "cancel":
            require(a["state"] in ("pending", "held", "approved", "granting"), "辞退できる申請がありません。")
            return dict(content=f'「{e["name"]}」への参加を取り消しますか？',
                        view=panels.buttons(("辞退を確定", panels.R,
                                            f'withdraw:{e["id"]}:{a["version"]}')))
        await self.svc.decide(e, uid, int(args[1]), "cancel", uid)
        return "辞退を受け付けました。"


@contextmanager
def instance_lock():
    """A single local writer prevents duplicate responses and conflicting approvals."""
    data = ROOT / "data"
    data.mkdir(exist_ok=True)
    with (data / "bot.lock").open("a+b") as stream:
        stream.seek(0)
        try:
            if os.name == "nt":
                import msvcrt
                msvcrt.locking(stream.fileno(), msvcrt.LK_NBLCK, 1)
            else:
                import fcntl
                fcntl.flock(stream, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except OSError:
            raise Notice("この作業フォルダーでは既にBotが起動しています。")
        yield


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--env", type=Path, default=ROOT / ".env")
    parser.add_argument("--prompt", action="store_true", help="未設定時だけトークンを非表示で入力")
    mode = parser.add_mutually_exclusive_group(required=True)
    mode.add_argument("--check", action="store_true", help="接続と権限の確認のみ")
    mode.add_argument("--public", action="store_true", help="単一サーバーの公開受付")
    mode.add_argument("--multi", action="store_true", help="複数サーバーに対応。各サーバーで /setup")
    args = parser.parse_args()
    cfg = {**dotenv_values(args.env, encoding="utf-8-sig", interpolate=False), **os.environ}
    token = cfg.get("DISCORD_TOKEN") or cfg.get("DISCORD_BOT_TOKEN")
    if not token and args.prompt and sys.stdin.isatty():
        from getpass import getpass
        token = getpass("Discord Bot Token (not saved): ").strip()
    if not token:
        print("DISCORD_TOKEN が未設定です。.env にBotのトークンを設定してください。")
        return 2
    client = EventBot(cfg, args)
    try:
        with instance_lock():
            client.run(token, log_handler=None)
    except Exception as exc:
        print(safe_error(exc))
        return 1
    return int(client.failed)


if __name__ == "__main__":
    sys.exit(main())
