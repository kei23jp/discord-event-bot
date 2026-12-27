"""Read the current workspace, simulate a normal member, and optionally issue one invite."""
import argparse
import asyncio
import records
from copy import deepcopy
from time import time

import discord
from invites import issue
from dotenv import dotenv_values

from bot import ROOT, safe_error
from model import Store, accepting, require
from service import Service
import panels


async def fetch_workspace(client, gid):
    guild = await client.fetch_guild(gid)
    guild._add_member(await guild.fetch_member(client.user.id))
    for channel in await guild.fetch_channels():
        guild._add_channel(channel)
    return guild


async def load_event(guild, event_id):
    ws = await records.restore(guild)
    require(ws, "運営設定を復元できません。")
    active = [e for e in ws.store.all("events") if accepting(e, time())
              and (not event_id or e["id"] == event_id)]
    require(len(active) == 1, "受付中のイベントIDを指定してください。")
    event = active[0]
    require(not ws.store.full(event), "定員に達しているため新規参加の検証と招待はできません。")
    print("Discordの投稿から復元", len(ws.store.all("events")), "件、対象の申請", len(ws.store.applicants(event)), "件")
    for app in ws.store.applicants(event):
        if app["state"] == "approved":
            member = await guild.fetch_member(app["user"])
            require(member.get_role(event["resources"]["role"]), "承認済みのロールが一致しません。")
    return ws.base, event


def sample_member(guild, roles):
    # Used only by discord.py's local permission calculator.
    return discord.Member(guild=guild, state=guild._state, data=dict(
        user=dict(id=1, username="sample", discriminator="0", avatar=None),
        roles=roles, flags=0, joined_at=None))


class LocalTrial:
    """An isolated adapter. No Discord client, network methods or persistent writes."""
    def __init__(self, event, approved):
        self.store = Store()
        self.store.put("events", event["id"], deepcopy(event))
        self.roles = []
        self.approved = approved
        self.controls = []

    async def review(self, event, app):
        card = panels.review(event, app)
        self.controls = [item.label for item in card["view"].children] if card["view"] else []

    async def refresh(self, event):
        panels.admin(event, self.store.counts(event))
        panels.public(event, accepting(event, time()) and not self.store.full(event))

    async def assign(self, event, user, add):
        require(user == 1 and event["resources"]["role"] == self.approved, "検証用の設定不一致")
        if add:
            self.roles.append(self.approved)
        else:
            self.roles.remove(self.approved)


async def simulate(guild, targets, event, approved):
    trial = LocalTrial(event, approved.id)
    svc = Service(trial)
    e = svc.event(event["id"])
    await svc.apply(e, 1, "検証用サンプル", "")
    await trial.review(e, svc.applicant(e, 1))
    require("承認" in trial.controls, "承認ボタンがありません。")
    for action, expected in [(None, "pending"), ("hold", "held"), ("approve", "approved"),
                             ("cancel", "cancelled")]:
        if action:
            await svc.decide(e, 1, svc.applicant(e, 1)["version"], action,
                             1 if action == "cancel" else 2)
        await trial.review(e, svc.applicant(e, 1))
        member = sample_member(guild, trial.roles)
        read = [int(c.permissions_for(member).view_channel) for c in targets]
        state = svc.applicant(e, 1)["state"]
        visible = int(expected == "approved")
        require(state == expected and read == [1, 0, 0, visible, visible], "申請状態と表示範囲が不一致です。")
        print("ローカル検証", state, read, trial.controls)


async def run(args):
    cfg = dotenv_values(ROOT / ".env", encoding="utf-8-sig", interpolate=False)
    gid = int(cfg["DISCORD_GUILD_ID"])
    async with discord.Client(intents=discord.Intents.none()) as client:
        await client.login(cfg.get("DISCORD_TOKEN") or cfg["DISCORD_BOT_TOKEN"])
        guild = await fetch_workspace(client, gid)
        base, event = await load_event(guild, args.event)
        bot = await guild.fetch_member(client.user.id)
        channels = {c.id: c for c in await guild.fetch_channels()}
        commands = await client.http.get_guild_commands(client.application_id, gid)
        require(any(c["name"] == "setup" and c["description"].startswith("イベント受付を初期設定")
                    and str(c.get("default_member_permissions")) == "8" for c in commands),
                "管理者向け /setup が未登録です。")
        print("管理者向け /setup 登録済み")
        ordinary = sample_member(guild, [])
        visible = [ch.id for ch in channels.values() if not isinstance(ch, discord.CategoryChannel)
                   and ch.permissions_for(ordinary).view_channel]
        print("通常参加者の閲覧可能チャンネル数", len(visible),
              "ようこそのみ", visible == [base["lobby"]])
        for cid in visible:
            ch = channels[cid]
            print("通常参加者の閲覧先", ch.type, ch.name, cid, "投稿可", ch.permissions_for(ordinary).send_messages)
        require(not channels[base["audit"]].permissions_for(ordinary).view_channel,
                "操作履歴の公開範囲を確認してください。")
        print("非公開の操作履歴", len([m async for m in channels[base["audit"]].history(limit=None)
                                   if m.author.id == bot.id]), "件")
        ids = event["resources"]
        approved = guild.get_role(ids["role"])
        require(approved and not approved.managed and approved.permissions.value == 0
                and approved < bot.top_role, "参加者ロールの設定を確認してください。")
        lobby = channels[base["lobby"]]
        targets = [lobby, channels[base["manage"]], channels[base["review"]],
                   channels[ids["info"]], channels[ids["chat"]]]
        print(guild.name, event["name"], "招待作成権限", lobby.permissions_for(bot).create_instant_invite)
        print("ようこそ / イベント管理 / 申請管理 / お知らせ / 交流")
        for roles in ([], [approved.id]):
            sample = sample_member(guild, roles)
            perms = [ch.permissions_for(sample) for ch in targets]
            read = [int(p.view_channel) for p in perms]
            print("承認済み" if roles else "新規", read)
            visible = int(bool(roles))
            require(read == [1,0,0,visible,visible] and not perms[0].send_messages
                    and perms[0].read_message_history and not perms[3].send_messages
                    and perms[4].send_messages == bool(roles), "申請前後の閲覧・投稿権限が不正です。")
        post = await lobby.fetch_message(ids["entry"])
        require(post.author.id == bot.id and any(getattr(b, "custom_id", "") ==
                f'event_entry:apply:{event["id"]}' and not b.disabled
                for row in post.components for b in row.children), "受付の参加申請ボタンが無効です。")
        print("申請ボタン確認済み", post.jump_url)
        admin = await channels[base["manage"]].fetch_message(ids["dashboard"])
        if any(getattr(b, "custom_id", "") == f'event_entry:invite:{event["id"]}' and not b.disabled
               for row in admin.components for b in row.children):
            print("招待発行ボタン確認済み", admin.jump_url)
        controls = {getattr(b, "custom_id", "") for row in admin.components for b in row.children}
        require(f'event_entry:guide:{event["id"]}' in controls and
                f'event_entry:recruit:{event["id"]}' not in controls, "管理カードが旧版です。")
        print("ツイプラ用は手動発行の案内に変更済み", admin.jump_url)
        await simulate(guild, targets, event, approved)
        if args.user:
            try:
                existing = await guild.fetch_member(args.user)
            except discord.NotFound as exc:
                if exc.code != 10007:
                    raise
                print("指定アカウントは未参加です。")
            else:
                print("指定アカウントは参加済みです。",
                      "対象イベント参加者", approved in existing.roles,
                      "閲覧範囲", [int(c.permissions_for(existing).view_channel) for c in targets])
                return
        if not (args.invite or args.probe):
            return
        require(lobby.permissions_for(bot).create_instant_invite and not event.get("archiving"),
                "招待を作成できません。")
        result = await issue(client, lobby, bot, event, args.user, probe=args.probe)
        if args.probe:
            print("検証リンクを発行・無効化しました。ロール指定が応答に含まれるか", result["role_echo"])
            return
        print("https://discord.gg/" + result["code"], "期限", result.get("expires_at"))
        print("ロール指定の応答", result.get("role_ids"), "対象指定の応答", result.get("target_user_ids"))


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("event", nargs="?")
    parser.add_argument("--user", type=int)
    mode = parser.add_mutually_exclusive_group()
    mode.add_argument("--invite", action="store_true")
    mode.add_argument("--probe", action="store_true")
    try:
        asyncio.run(run(parser.parse_args()))
    except Exception as err:
        print(safe_error(err))
        raise SystemExit(1)
