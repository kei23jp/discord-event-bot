"""Discord provisioning. Only resources created and recorded by this installation are used."""
import discord as d
import panels
import records
from model import Notice, require, accepting
from time import time

REASON = "イベント受付Bot"
READ = dict(view_channel=True, read_message_history=True)
LOCK = dict(send_messages=False, send_messages_in_threads=False,
            create_public_threads=False, create_private_threads=False, add_reactions=False)


def access(guild, organizer, audience=None, *, public=False, chat=False):
    acl = {guild.default_role: d.PermissionOverwrite(
        view_channel=public, read_message_history=public, **LOCK)}
    if audience:
        acl[audience] = d.PermissionOverwrite(**READ, send_messages=chat, add_reactions=chat)
    if organizer:
        acl[organizer] = d.PermissionOverwrite(**READ, send_messages=True)
    acl[guild.me] = d.PermissionOverwrite(**READ, send_messages=True, embed_links=True)
    return acl


def verify(channel, expected):
    # Refuse unexpected role/member overrides before sending private content.
    permitted = {target.id for target in expected}
    require(all(t.id in permitted for t in channel.overwrites),
            "想定外のチャンネル権限があります。公開を停止しました。")
    for target, rule in expected.items():
        require(channel.overwrites_for(target) == rule,
                "権限の設定を確認できません。対象チャンネルの権限を確認してください。")


class Workspace:
    def __init__(self, guild, store, organizer=None):
        self.guild, self.store, self.organizer = guild, store, organizer
        store.writer = self
        self.base = store.get("config", "home") or {}
        require(not self.base or (self.base["bot"] == guild.me.id and self.base["admin"] == organizer),
                "保存済みのBot・運営ロールと設定が違います。")
        self.base.update(bot=guild.me.id, admin=organizer)

    async def save_base(self):
        self.store.put("config", "home", self.base)

    def role(self, key):
        if not key:
            return None
        role = self.guild.get_role(key)
        require(role and not role.is_default() and not role.managed,
                f"指定ロール ({key}) がないか、利用できません。")
        return role

    def is_admin(self, member):
        return member.guild_permissions.administrator or (
            self.organizer is not None and member.get_role(self.organizer) is not None)

    def can_apply(self, member, channel_id, event):
        if member.guild.id != self.guild.id or channel_id != self.base["lobby"]:
            return False
        lobby = self.home("lobby")
        permissions = lobby.permissions_for(member)
        return bool(event["resources"].get("entry") and permissions.view_channel
                    and permissions.read_message_history)

    def acl(self, audience=None, **kwargs):
        return access(self.guild, self.role(self.organizer), audience, **kwargs)

    def channel(self, channel_id):
        result = self.guild.get_channel(channel_id)
        require(result is not None, f"保存したチャンネル ({channel_id}) がありません。")
        return result

    def home(self, name):
        ch = self.channel(self.base[name])
        verify(ch, self.acl(public=name == "lobby"))
        return ch

    async def ensure_channel(self, ids, key, label, acl, save, category=None):
        if key in ids:
            channel = await self.guild.fetch_channel(ids[key])
        else:
            if category is None:
                channel = await self.guild.create_category(label, overwrites=acl, reason=REASON)
            else:
                channel = await self.guild.create_text_channel(
                    label, category=category, overwrites=acl, reason=REASON)
            ids[key] = channel.id
            await save()
        verify(channel, acl)
        return channel

    async def post(self, ch, ids, key, save=None, **kwargs):
        if ids.get(key):
            try:
                await ch.get_partial_message(ids[key]).edit(**kwargs)
                return
            except d.NotFound as err:
                if err.code != 10008 or key in ("dashboard", "message", "panel"):
                    raise
        msg = await ch.send(**kwargs, silent=True)
        ids[key] = msg.id
        if save:
            await save()

    async def setup(self, policy_url=None):
        g, ids = self.guild, self.base
        self.role(self.organizer)
        root = await self.ensure_channel(ids, "root", "イベント運営", self.acl(), self.save_base)
        for key, label in (("manage", "イベント管理"), ("review", "申請管理"),
                           ("audit", "操作履歴"), ("lobby", "ようこそ")):
            if key == "lobby" and key in ids:
                # The pre-existing welcome channel can be outside the bot category.
                verify(await g.fetch_channel(ids[key]), self.acl(public=True))
                continue
            await self.ensure_channel(ids, key, label, self.acl(public=key == "lobby"), self.save_base, root)
        await self.post(self.home("lobby"), ids, "guide", self.save_base, **panels.welcome_guide(policy_url))
        await self.index_panel()
        await self.save_base()

    async def index_panel(self):
        manage = self.home("manage")
        await self.post(manage, self.base, "panel", **records.config_card(
            self.base, len(self.store.rows.get("events", {}))))

    async def mark(self):
        manage = self.home("manage")
        topic = records.marker(self.guild) + str(self.base["panel"])
        require(not manage.topic or manage.topic == topic, "管理チャンネルのトピックが変更されています。")
        if not manage.topic:
            await manage.edit(topic=topic, reason=REASON)

    async def audit(self, actor, event, action, member=None, at=None):
        labels = dict(create="作成", edit="編集", apply="申請", approve="承認", hold="保留",
                      reject="却下", cancel="辞退", revoke="承認取消", settings="設定変更",
                      close="受付終了", open="受付再開", end="アーカイブ", deadline="期限到達")
        who = f"<@{actor}>" if actor else "自動処理"
        target = f" → <@{member}>" if member and member != actor else ""
        await self.home("audit").send(
            f'<t:{at or int(time())}:f>　{labels.get(action, action)}　{who}{target}　イベント {event}',
            silent=True, allowed_mentions=d.AllowedMentions.none())

    async def verify_setup(self):
        """Re-read the live permissions and posts, independently of the gateway cache."""
        for key in ("manage", "review", "lobby", "audit"):
            ch = await self.guild.fetch_channel(self.base[key])
            lobby = key == "lobby"
            verify(ch, self.acl(public=lobby))
            require(lobby or ch.category_id == self.base["root"], "受付・管理チャンネルの配置を確認してください。")
            if key in ("manage", "lobby"):
                msg = await ch.fetch_message(self.base["guide" if lobby else "panel"])
                require(msg.author.id == self.guild.me.id, "管理・受付の投稿者を確認してください。")
                if not lobby:
                    require(any(getattr(item, "custom_id", None) == panels.PREFIX + "new"
                                for row in msg.components for item in row.children),
                            "イベント追加ボタンが見つかりません。")

    async def verify_event(self, e):
        ids = e["resources"]
        role = self.role(ids["role"])
        require(role.permissions.value == 0 and role < self.guild.me.top_role and
                role.id != self.organizer, "参加者ロールの設定を確認してください。")
        for key in ("info", "chat", "category"):
            ch = await self.guild.fetch_channel(ids[key])
            verify(ch, self.acl(role, chat=key == "chat"))
            if key != "category":
                require(ch.category_id == ids["category"], "イベントの配置を確認してください。")

    async def provision(self, e):
        ids = e["resources"]
        save = lambda: self.store.save(e)
        label = f'{e["name"]}・{e["id"][:5]}'
        if "role" not in ids:
            role = await self.guild.create_role(name=label, permissions=d.Permissions.none(), reason=REASON)
            ids["role"] = role.id
            await save()
        else:
            role = self.role(ids["role"])
        require(role.permissions.value == 0 and role < self.guild.me.top_role,
                "参加者ロールの権限またはBotのロール位置を確認してください。")
        cat = await self.ensure_channel(ids, "category", label, self.acl(role), save)
        info = await self.ensure_channel(ids, "info", "お知らせ", self.acl(role), save, cat)
        await self.ensure_channel(ids, "chat", "交流", self.acl(role, chat=True), save, cat)
        await self.post(info, ids, "notice", save,
                        embeds=[panels.overview(e, private=True, preview=True), panels.limited(e)])
        e["phase"] = "open"
        try:
            await self.refresh(e)
        except Exception:
            e["phase"] = "building"
            await save()
            raise
        await save()

    async def update_panel(self, e):
        ids = e["resources"]
        await self.post(self.home("manage"), ids, "dashboard", **records.event_card(e, self.store))

    async def refresh(self, e):
        ids = e["resources"]
        await self.post(self.home("lobby"), ids, "entry",
                        **panels.public(e, accepting(e, time()) and not self.store.full(e)))

    async def update_info(self, e):
        ids = e["resources"]
        info = await self.guild.fetch_channel(ids["info"])
        verify(info, self.acl(self.role(ids["role"])))
        await self.post(info, ids, "notice", lambda: self.store.save(e),
                        embeds=[panels.overview(e, private=True, preview=True), panels.limited(e)])

    async def remind(self, e):
        ch = await self.guild.fetch_channel(e["resources"]["info"])
        verify(ch, self.acl(self.role(e["resources"]["role"])))
        await ch.send(f'開催まで24時間以内です。**{e["name"]}** は <t:{e["date"]}:F> 開始です。'
                      '集合場所と持ち物をご確認ください。')

    async def review(self, e, a):
        await self.post(self.home("review"), a, "message", **records.review_card(e, a))

    async def assign(self, e, user, add):
        role = self.role(e["resources"]["role"])
        require(role < self.guild.me.top_role and (not add or role.permissions.value == 0),
                "参加者ロールの権限と順序を確認してください。")
        try:
            member = await self.guild.fetch_member(user)
        except d.NotFound:
            require(not add, "申請者がサーバーにいません。")
            return
        if add:
            await self.verify_event(e)
            await member.add_roles(role, reason=REASON)
        else:
            await member.remove_roles(role, reason=REASON)

    async def archive(self, e):
        # Keep the history for organizers, never delete existing messages or unrelated roles.
        for key in ("info", "chat", "category"):
            channel = await self.guild.fetch_channel(e["resources"][key])
            changed = await channel.edit(overwrites=self.acl(), reason=REASON)
            verify(changed, self.acl())
