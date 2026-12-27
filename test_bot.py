"""Offline Discord integration tests. No account, token or network access."""
import unittest
from types import SimpleNamespace as NS
from unittest.mock import patch
from time import time

import discord as d

import panels
from bot import EventBot, select_guild
from model import Store, Notice, details, new_event, date_text, when
from service import Service
from workspace import Workspace


def info(name="交流会"):
    return details(name, "2027/02/14 10:00", "初心者歓迎", "https://twipla.jp/events/123", "限定情報ABC")


def member(uid, roles):
    return dict(user=dict(id=uid, username=f"user{uid}", avatar=None, discriminator="0"),
                roles=roles, flags=0, joined_at=None)


class DiscordHTTP:
    """Stub only the remote Discord boundary; use real role/channel permission evaluation."""
    def __init__(self, guild):
        self.g = guild
        self.roles = {6: [], 7: [], 8: []}
        self.channels = {}
        self.messages = {}
        self.fail_add = self.fail_chat = False

    async def create_role(self, guild, **kw):
        data = dict(id=100+len(self.g.roles), position=1, name=kw["name"], permissions="0")
        self.g._roles[data["id"]] = d.Role(guild=self.g, state=self.g._state, data=data)
        return data

    async def create_channel(self, guild, kind, **kw):
        if self.fail_chat and kw["name"] == "交流":
            raise RuntimeError("simulated network failure")
        key = 200 + len(self.channels)
        data = dict(kw, id=key, type=int(kind), guild_id=guild, position=0)
        self.channels[key] = data
        return data

    async def get_channel(self, key):
        return self.channels[key]

    async def edit_channel(self, key, **kw):
        self.channels[key].update(kw)
        return self.channels[key]

    async def get_member(self, guild, user):
        return member(user, self.roles[user])

    async def add_role(self, guild, user, role, **kw):
        if self.fail_add:
            raise RuntimeError("simulated permission failure")
        self.roles[user] = list(set(self.roles[user] + [role]))

    async def remove_role(self, guild, user, role, **kw):
        self.roles[user] = [r for r in self.roles[user] if r != role]


class Integration(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        import asyncio
        asyncio.get_running_loop().slow_callback_duration = 5
        self.db = Store()
        self.bot = EventBot({}, NS(multi=False, public=False, check=False))
        state = self.bot._connection
        state.user = d.ClientUser(state=state, data=member(3, [])["user"])
        roles = [dict(id=1, name="@everyone", permissions=str(d.Permissions.text().value | 1024), position=0),
                 dict(id=2, name="bot", permissions=str(d.Permissions.all().value), position=10),
                 dict(id=4, name="admin", permissions="0", position=12)]
        self.guild = g = d.Guild(state=state, data=dict(id=1, name="example−server", owner_id=10,
                                                         roles=roles, members=[member(3, [2])]))
        state.http = self.http = DiscordHTTP(g)
        self.admin = d.Member(data=member(5, [4]), guild=g, state=state)
        self.ws = Workspace(g, self.db, 4)
        messages = self.http.messages

        async def send(ch, content=None, **kw):
            kw["content"] = content
            key = 300 + len(messages)
            messages[key] = (ch.id, kw)
            return NS(id=key)

        async def edit(msg, **kw):
            assert messages[msg.id][0] == msg.channel.id
            messages[msg.id] = (msg.channel.id, kw)
        async def read(ch, mid):
            cid, body = messages[mid]
            assert cid == ch.id
            view = body.get("view")
            return NS(id=mid, jump_url="mock", author=ch.guild.me, embeds=body.get("embeds", [body["embed"]] if "embed" in body else []),
                      components=[NS(children=view.children)] if view else [])

        async def history(ch, **kwargs):
            for mid, (cid, _) in messages.items():
                if cid == ch.id:
                    yield await read(ch, mid)

        self.enterContext(patch.object(d.TextChannel, "fetch_message", read))
        self.enterContext(patch.object(d.TextChannel, "history", history))
        self.enterContext(patch.object(d.TextChannel, "send", send))
        self.enterContext(patch.object(d.PartialMessage, "edit", edit))
        await self.ws.setup()
        self.session = self.bot.bind(self.ws)
        self.svc = self.session.svc
        self.user = await g.fetch_member(6)

    async def restore(self):
        import records
        await self.ws.mark()
        ch = await self.guild.fetch_channel(self.ws.base["manage"])
        self.guild._channels[ch.id] = ch
        return await records.restore(self.guild)

    async def create(self, title="交流会"):
        e = new_event(info(title), 5)
        await self.svc.publish(e, 5)
        return self.svc.event(e["id"])

    async def test_gateway_dispatch(self):
        from unittest.mock import patch
        with patch.object(self.bot, "_schedule_event") as schedule:
            self.bot.dispatch("socket_event_type", "READY")
            self.bot.dispatch("ready")
            schedule.assert_called_once_with(self.bot.on_ready, "on_ready")

    async def test_setup_readback(self):
        messages = self.http.messages
        author = self.guild.me

        async def read(channel, message_id):
            channel_id, payload = messages[message_id]
            self.assertEqual(channel.id, channel_id)
            components = [NS(children=payload["view"].children)] if "view" in payload else []
            return NS(author=author, components=components)

        with patch.object(d.TextChannel, "fetch_message", read):
            await self.ws.verify_setup()
            messages[self.ws.base["panel"]][1].pop("view")
            with self.assertRaises(Notice):
                await self.ws.verify_setup()

    async def test_code_grant_uses_server_roles_instead_of_reinvite(self):
        from io import StringIO
        from contextlib import redirect_stdout
        from unittest.mock import AsyncMock
        self.bot._connection._guilds[self.guild.id] = self.guild
        self.guild._roles[2] = d.Role(guild=self.guild, state=self.guild._state,
                                      data=dict(id=2, name="bot", permissions="0", position=10))
        self.bot.application_info = AsyncMock(return_value=NS(bot_require_code_grant=True))
        self.bot.config["DISCORD_GUILD_ID"] = str(self.guild.id)
        output = StringIO()
        with redirect_stdout(output), self.assertRaises(Notice):
            await self.bot.initialize()
        self.assertIn("Code Grant", output.getvalue())
        self.assertIn("サーバー設定", output.getvalue())
        self.assertNotIn("oauth2/authorize", output.getvalue())

    async def test_guild_and_setup(self):
        self.assertIs(select_guild([self.guild], 0, "example-server"), self.guild)
        with self.assertRaises(Notice):
            select_guild([self.guild, self.guild], 0, "example-server")
        with self.assertRaises(Notice):
            select_guild([self.guild], 22, "example-server")
        await Workspace(self.guild, self.db, 4).setup()
        self.assertEqual((len(self.http.channels), len(self.http.messages)), (5, 2))
        lobby = self.ws.home("lobby")
        self.assertTrue(lobby.permissions_for(await self.guild.fetch_member(7)).view_channel)
        self.assertTrue(lobby.permissions_for(self.user).view_channel)
        self.assertFalse(lobby.permissions_for(self.user).send_messages)
        self.assertFalse(lobby.permissions_for(self.user).create_public_threads)
        self.assertFalse(self.ws.home("review").permissions_for(self.user).view_channel)
        self.assertTrue(self.ws.home("manage").permissions_for(self.admin).view_channel)

    async def test_approval_isolation_and_withdrawal(self):
        a, b = await self.create("A"), await self.create("B")
        info_a = self.ws.channel(a["resources"]["info"])
        info_b = self.ws.channel(b["resources"]["info"])
        self.assertFalse(info_a.permissions_for(self.user).view_channel)
        await self.svc.apply(a, 6, "alice", "test")
        with self.assertRaises(Notice):
            await self.svc.apply(a, 6, "alice", "duplicate")
        await self.svc.decide(a, 6, 1, "hold", 5)
        self.assertFalse(info_a.permissions_for(await self.guild.fetch_member(6)).view_channel)
        with self.assertRaises(Notice):
            await self.svc.decide(a, 6, 1, "approve", 5)
        await self.svc.decide(a, 6, 2, "approve", 5)
        u = await self.guild.fetch_member(6)
        self.assertTrue(info_a.permissions_for(u).view_channel)
        self.assertFalse(info_a.permissions_for(u).send_messages)
        self.assertTrue(self.ws.channel(a["resources"]["chat"]).permissions_for(u).send_messages)
        self.assertFalse(info_b.permissions_for(u).view_channel)
        await self.svc.apply(b, 6, "alice", "")
        await self.svc.decide(b, 6, 1, "approve", 5)
        await self.svc.decide(a, 6, 3, "cancel", 6)
        u = await self.guild.fetch_member(6)
        self.assertFalse(info_a.permissions_for(u).view_channel)
        self.assertTrue(info_b.permissions_for(u).view_channel)
        await self.svc.decide(b, 6, 2, "revoke", 5)
        self.assertFalse(info_b.permissions_for(await self.guild.fetch_member(6)).view_channel)

    async def test_preview_and_access(self):
        args = ["交流会", "2027/02/14 10:00", "公開用", "", "限定情報ABC"]
        mod = NS(user=self.admin)
        plain = NS(user=self.user, channel_id=self.ws.base["lobby"])
        with self.assertRaises(Notice):
            await self.session.dispatch_action(plain, ["preview"], args)
        before = len(self.http.channels)
        response = await self.session.dispatch_action(mod, ["preview"], args)
        self.assertEqual(before, len(self.http.channels))
        key = response["view"].children[0].custom_id.removeprefix(panels.PREFIX).split(":")
        with self.assertRaises(Notice):
            await self.session.dispatch_action(plain, key)
        await self.session.dispatch_action(mod, key)
        with self.assertRaises(Notice):
            await self.session.dispatch_action(mod, key)
        e, = self.db.all("events")
        data = self.http.messages[e["resources"]["entry"]][1]
        self.assertNotIn("限定情報ABC", str(data["embed"].to_dict()))
        await self.session.dispatch_action(plain, ["submit", e["id"]], ["Alice", ""])
        with self.assertRaises(Notice):
            await self.session.dispatch_action(plain, ["approve", e["id"], "6", "1"])
        await self.session.dispatch_action(mod, ["reject", e["id"], "6", "1"])
        self.assertIn("却下", await self.session.dispatch_action(plain, ["status", e["id"]]))
        self.assertEqual(self.http.roles[6], [])

    async def test_resume_and_retry(self):
        self.http.fail_chat = True
        with self.assertRaises(RuntimeError):
            await self.create()
        e, = self.db.all("events")
        self.assertEqual(e["phase"], "building")
        self.assertNotIn("entry", e["resources"])
        self.http.fail_chat = False
        await self.svc.repair()
        self.assertEqual(len(self.http.channels), 8)
        e = self.svc.event(e["id"])
        await self.svc.apply(e, 6, "me", "")
        self.http.fail_add = True
        with self.assertRaises(RuntimeError):
            await self.svc.decide(e, 6, 1, "approve", 5)
        self.assertEqual(self.svc.applicant(e, 6)["state"], "granting")
        self.http.fail_add = False
        await self.svc.repair()
        self.assertEqual(self.svc.applicant(e, 6)["state"], "approved")
        self.assertEqual(len(self.http.roles[6]), 1)

    async def test_capacity_close_archive(self):
        e = await self.create()
        await self.svc.apply(e, 6, "me", "")
        await self.svc.apply(e, 7, "other", "")
        e["capacity"] = 1
        e["deadline"] = int(time()) - 1
        await self.svc.tick(e, time())
        self.assertEqual(e["phase"], "closed")
        with self.assertRaises(Notice):
            await self.svc.apply(e, 8, "late", "")
        await self.svc.decide(e, 6, 1, "approve", 5)
        with self.assertRaises(Notice):
            await self.svc.decide(e, 7, 1, "approve", 5)
        e["archiving"] = True
        await self.svc.change(e, 5, "end")
        self.assertEqual(e["phase"], "archived")
        self.assertNotIn(e["resources"]["role"], self.http.roles[6])
        for key in ("info", "chat"):
            channel = await self.guild.fetch_channel(e["resources"][key])
            self.assertFalse(channel.permissions_for(await self.guild.fetch_member(6)).view_channel)

    async def test_tampered_permissions(self):
        e = await self.create()
        info_id = e["resources"]["info"]
        self.http.channels[info_id]["permission_overwrites"].append(
            dict(id=999, type=0, allow=1024, deny=0))
        with self.assertRaises(Notice):
            await self.ws.update_info(e)

    async def test_forms(self):
        e = await self.create()
        for form in (panels.event_form(e, None), panels.option_form(e, None), panels.apply_form(None)):
            data = form.to_dict()
            self.assertLessEqual(len(data["components"]), 5)
        self.assertEqual(date_text(when("2027-02-14 10:00")), "2027/02/14 10:00")
        with self.assertRaises(Notice):
            when("2027/02/29 10:00")
        with self.assertRaises(Notice):
            details("test", "2027/02/14 10:00", "test", "javascript:alert(1)", "")

    async def test_real_modal_to_review(self):
        from unittest.mock import AsyncMock
        response = NS(send_modal=AsyncMock(), defer=AsyncMock(), is_done=lambda: True)
        i = NS(guild_id=1, user=self.admin, response=response, edit_original_response=AsyncMock())
        await self.session.handle(i, ["new"])
        form = response.send_modal.await_args.args[0]
        values = ["新規", "2027/01/01 10:00", "公開", "", "個別案内"]
        submitted = form.to_dict()["components"]
        for item, value in zip(submitted, values):
            item["component"]["value"] = value
        form._refresh(i, submitted, {})
        await form.on_submit(i)
        params = i.edit_original_response.await_args.kwargs
        self.assertEqual(params["embeds"][1].description, "個別案内")
        key = params["view"].children[0].custom_id
        i.type, i.data = d.InteractionType.component, {"custom_id": key}
        i.channel_id, i.message = self.ws.base["manage"], NS(author=self.guild.me)
        await self.bot.on_interaction(i)
        e, = self.db.all("events")
        self.assertEqual(e["name"], "新規")
        self.assertEqual(e["phase"], "open")

    async def test_edit_and_stale_preview(self):
        e = await self.create()
        mod = NS(user=self.admin)
        new = ["変更後", "2027/03/01 10:00", "公開", "", "限定変更"]
        a = await self.session.dispatch_action(mod, ["preview", e["id"], "0"], new)
        b = await self.session.dispatch_action(mod, ["preview", e["id"], "0"], new)
        def confirm(view):
            return view["view"].children[0].custom_id.removeprefix(panels.PREFIX).split(":")
        await self.session.dispatch_action(mod, confirm(a))
        with self.assertRaises(Notice):
            await self.session.dispatch_action(mod, confirm(b))
        updated = self.svc.event(e["id"])
        self.assertEqual(updated["name"], "変更後")
        self.assertNotIn("限定変更", str(self.http.messages[updated["resources"]["entry"]][1]["embed"].to_dict()))
        self.assertEqual(updated["resources"], e["resources"])

    async def test_restart_and_recover_approval_failure(self):
        e = await self.create()
        await self.svc.apply(e, 6, "Alice", "")
        self.http.fail_add = True
        with self.assertRaises(RuntimeError):
            await self.svc.decide(e, 6, 1, "approve", 5)
        restarted = Service(await self.restore())
        saved = restarted.event(e["id"])
        await restarted.decide(saved, 6, 2, "revoke", 5)
        await restarted.repair()
        self.assertEqual(restarted.applicant(saved, 6)["state"], "revoked")
        self.assertNotIn(e["resources"]["role"], self.http.roles[6])

    async def test_reminder_once(self):
        from unittest.mock import AsyncMock
        e = await self.create()
        e["reminder"] = True
        self.ws.remind = AsyncMock()
        await self.svc.tick(e, e["date"] - 86401)
        self.ws.remind.assert_not_awaited()
        await self.svc.tick(e, e["date"] - 86400)
        await self.svc.tick(self.svc.event(e["id"]), e["date"] - 100)
        self.ws.remind.assert_awaited_once()

    async def test_trial_rechecks_capacity_from_management_records(self):
        from trial import load_event
        e = await self.create()
        e["capacity"] = 1
        await self.db.save(e)
        await self.svc.apply(e, 6, "参加希望", "")
        await self.svc.decide(e, 6, 1, "approve", 5)
        await self.restore()
        with self.assertRaisesRegex(Notice, "定員"):
            await load_event(self.guild, e["id"])

    async def test_newcomer_isolated_trial(self):
        import io
        from contextlib import redirect_stdout
        from trial import simulate
        from invites import invite_data
        e = await self.create()
        participant = self.guild.get_role(e["resources"]["role"])
        channels = [self.ws.home(k) for k in ("lobby", "manage", "review")]
        channels.extend(self.ws.channel(e["resources"][k]) for k in ("info", "chat"))
        with redirect_stdout(io.StringIO()):
            await simulate(self.guild, channels, e, participant)
        self.assertEqual(self.db.applicants(e), [])
        self.assertEqual(self.http.roles[6], [])
        payload = invite_data(123)
        self.assertEqual(payload["target_user_ids"], ["123"])
        self.assertNotIn("role_ids", payload)
        self.assertEqual((payload["max_age"], payload["max_uses"]), (3600, 1))

    async def invite_fixture(self):
        from unittest.mock import AsyncMock
        e = await self.create()
        uid = self.guild.owner_id
        operator = d.Member(data=member(uid, []), guild=self.guild, state=self.guild._state)
        i = NS(user=operator, guild_id=self.guild.id, channel_id=self.ws.base["manage"],
               message=NS(id=e["resources"]["dashboard"], author=self.guild.me),
               response=NS(defer=AsyncMock(), is_done=lambda: True),
               edit_original_response=AsyncMock(), type=d.InteractionType.component,
               data={"custom_id": panels.PREFIX + "invite:" + e["id"]})
        self.bot.http.request = AsyncMock(return_value=dict(
            max_uses=1, max_age=3600, channel={"id": self.ws.base["lobby"]}, code="unittest"))
        return e, i

    async def test_one_click_ephemeral(self):
        e, i = await self.invite_fixture()
        buttons = self.http.messages[i.message.id][1]["view"].children
        self.assertIn("個別招待（1回）", [b.label for b in buttons])
        self.assertIn("ツイプラ掲載手順", [b.label for b in buttons])
        await self.bot.on_interaction(i)
        i.response.defer.assert_awaited_once_with(ephemeral=True, thinking=True)
        self.assertIn("discord.gg/unittest", i.edit_original_response.await_args.kwargs["content"])
        payload = self.bot.http.request.await_args.kwargs["json"]
        self.assertNotIn("role_ids", payload)
        self.assertEqual(payload["max_uses"], 1)
        self.assertNotIn("unittest", str(self.db.all("events")))
        await self.bot.on_interaction(i)
        self.bot.http.request.assert_awaited_once()
        self.assertIn("10秒", i.edit_original_response.await_args.kwargs["content"])

    async def test_manual_invitation_guide_never_creates_an_invite(self):
        e, i = await self.invite_fixture()
        for action in ("guide", "recruit"):
            i.data["custom_id"] = f'{panels.PREFIX}{action}:{e["id"]}'
            await self.bot.on_interaction(i)
            msg = i.edit_original_response.await_args.kwargs["content"]
            self.assertIn("30日", msg)
            self.assertIn("無制限", msg)
            self.assertIn(f'<#{self.ws.base["lobby"]}>', msg)
            self.assertIn("未設定", msg)
        self.bot.http.request.assert_not_awaited()
        self.assertEqual(e, self.svc.event(e["id"]))
        with self.assertRaises(Notice):
            await self.session.dispatch_action(NS(user=self.user), ["guide", e["id"]])

    async def test_manual_link_is_independent_of_deadline(self):
        from unittest.mock import AsyncMock
        e, i = await self.invite_fixture()
        self.bot.delete_invite = AsyncMock()
        e["deadline"] = int(time()) - 1
        await self.db.save(e)
        with self.assertRaises(Notice):
            await self.svc.apply(e, 6, "Alice", "")
        await self.svc.tick(e, time())
        self.assertEqual(self.svc.event(e["id"])["phase"], "closed")
        self.bot.delete_invite.assert_not_awaited()
        self.bot.http.request.assert_not_awaited()

    async def test_invite_guard(self):
        e, i = await self.invite_fixture()
        args = ["invite", e["id"]]
        with self.assertRaises(Notice):
            await self.session.dispatch_action(NS(user=self.user), args)
        with self.assertRaises(Notice):
            await self.session.dispatch_action(NS(user=self.admin, channel_id=i.channel_id, message=i.message), args)
        i.channel_id = self.ws.base["lobby"]
        with self.assertRaises(Notice):
            await self.session.dispatch_action(i, args)
        i.channel_id = self.ws.base["manage"]
        for change in (dict(phase="closed"), dict(phase="archived"),
                       dict(deadline=int(time())-1), dict(archiving=True)):
            await self.db.save(dict(e, **change))
            with self.assertRaises(Notice):
                await self.session.dispatch_action(i, args)
        await self.db.save(dict(e, capacity=1))
        self.db.put("apply:" + e["id"], 6, {"state": "approved"})
        with self.assertRaises(Notice):
            await self.session.dispatch_action(i, args)
        self.bot.http.request.assert_not_awaited()

    async def test_invite_limit_and_revoke(self):
        from unittest.mock import AsyncMock
        from invites import issue, lifetime_for, invite_data
        e, i = await self.invite_fixture()
        self.assertEqual(lifetime_for(dict(e, deadline=350), 200), 150)
        self.assertNotIn("role_ids", invite_data())
        self.bot.delete_invite = AsyncMock()
        self.bot.http.request.return_value.update(max_uses=0)
        with self.assertRaises(Notice):
            await issue(self.bot, self.ws.home("lobby"), self.guild.me, e)
        self.bot.delete_invite.assert_awaited_once()

    async def test_private_support_route(self):
        i = NS(user=self.user, channel_id=self.ws.base["lobby"])
        result = await self.session.dispatch_action(i, ["privacy"])
        self.assertIn("削除", result["content"])
        await self.session.dispatch_action(i, ["report"], ["訂正の依頼"])
        channel, body = list(self.http.messages.values())[-1]
        self.assertEqual(channel, self.ws.base["review"])
        self.assertEqual(body["embed"].description, "訂正の依頼")
        with self.assertRaises(Notice):
            await self.session.dispatch_action(i, ["report"], ["連続送信"])

    async def test_restore_cards_and_reapply(self):
        e = await self.create("特別な回")
        name = r"X_user\*名前*"
        note = "改行\n# 追記 | **注意**"
        await self.svc.apply(e, 6, name, note)
        await self.svc.decide(e, 6, 1, "cancel", 6)
        old = self.svc.applicant(e, 6)
        old["updated"] -= 61
        await self.db.save_app(e, old)
        await self.svc.apply(e, 6, name, note)
        restored = await self.restore()
        again = Service(restored)
        loaded = again.event(e["id"])
        for k in e:
            self.assertEqual(loaded[k], e[k])
        a, = restored.store.applicants(loaded)
        self.assertEqual((a["version"], a["name"], a["note"], a["message"]),
                         (3, name, note, old["message"]))
        await again.decide(loaded, 6, 3, "approve", 5)
        fresh = await self.restore()
        self.assertEqual(fresh.store.counts(loaded), (1, 0))
        self.assertNotIn(note, str(self.http.messages[loaded["resources"]["entry"]]))

    async def test_missing_record_stops_recovery(self):
        e = await self.create()
        await self.svc.apply(e, 6, "abc", "")
        mid = self.svc.applicant(e, 6)["message"]
        await self.bot.deleted(1, {mid})
        with self.assertRaises(Notice):
            self.session.check()
        self.http.messages.pop(mid)
        with self.assertRaises(Notice):
            await self.restore()

    async def test_missing_dashboard_stops_recovery(self):
        e = await self.create()
        self.http.messages.pop(e["resources"]["dashboard"])
        with self.assertRaises(Notice):
            await self.restore()

    async def test_multi_server_setup_and_isolation(self):
        from unittest.mock import AsyncMock
        from copy import copy
        import asyncio
        import records
        client = self.bot
        client.args.multi = True
        state = copy(client._connection)
        roles = [dict(id=20, name="@everyone", permissions=str(d.Permissions.text().value | 1024), position=0),
                 dict(id=21, name="bot", permissions=str(d.Permissions.all().value), position=10)]
        other = d.Guild(state=state, data=dict(id=20, name="second", owner_id=5, roles=roles,
                                               members=[member(3, [21])]))
        state.http = http = DiscordHTTP(other)
        http.channels.update({i: {} for i in range(50)})
        client.started = True
        client.http.get_guild_commands = AsyncMock(return_value=[{"id": "91", "name":"other", "type": 1}])
        client.http.upsert_guild_command = AsyncMock(return_value={"id": "92"})
        client.allowed = {1}
        await client.on_guild_join(other)
        client.http.get_guild_commands.assert_not_awaited()
        client.allowed.add(20)
        await client.on_guild_join(other)
        self.assertEqual(len(other.channels), 0)
        self.assertNotIn(other.id, client.sessions)
        self.assertEqual(client.commands[20], 92)
        i = NS(type=d.InteractionType.application_command, data={"name": "setup", "id":"92"},
               guild=other, guild_id=20, user=await other.fetch_member(6),
               response=NS(defer=AsyncMock()), edit_original_response=AsyncMock())
        await client.on_interaction(i)
        self.assertIn("管理者専用", i.edit_original_response.await_args.kwargs["content"])
        i.user = d.Member(data=member(5, []), guild=other, state=state)
        await client.on_interaction(i)
        self.assertEqual(len(other.channels), 0)
        self.assertIn("view", i.edit_original_response.await_args.kwargs)
        i.type = d.InteractionType.component
        i.data = {"custom_id":panels.PREFIX + "setup_public"}
        i.message = NS(author=other.me)
        await client.on_interaction(i)
        self.assertIn(20, client.sessions, i.edit_original_response.await_args)
        second = client.sessions[20]
        self.assertIsNot(self.session.lock, second.lock)
        self.assertNotIn("tester", second.workspace.base)
        self.assertEqual(second.workspace.home("lobby").name, "ようこそ")
        self.assertFalse(second.workspace.home("audit").permissions_for(await other.fetch_member(6)).view_channel)
        self.assertNotIn("tester", self.ws.base)
        first_event = await self.create()
        b = new_event(info("別のサーバー"), 5, first_event["id"])
        await second.svc.publish(b, 5)
        await asyncio.gather(self.svc.apply(first_event, 6, "A", ""),
                             second.svc.apply(b, 6, "B", ""))
        await second.svc.decide(b, 6, 1, "approve", 5)
        self.assertEqual(self.svc.applicant(first_event, 6)["name"], "A")
        self.assertEqual(self.db.counts(first_event), (0, 1))
        self.assertEqual(second.db.counts(b), (1, 0))
        ch = await other.fetch_channel(second.workspace.base["manage"])
        other._channels[ch.id] = ch
        loaded = await records.restore(other)
        self.assertEqual(loaded.store.counts(b), (1, 0))
        await client.on_guild_remove(other)
        self.assertNotIn(20,client.sessions)
        with self.assertRaises(Notice):
            second.check()
        self.session.check()

    async def test_setup_command_collision(self):
        from unittest.mock import AsyncMock
        self.bot.http.get_guild_commands = AsyncMock(return_value=[
            {"name":"setup", "description":"別の機能", "type":1, "id":"9"}])
        self.bot.http.upsert_guild_command = AsyncMock()
        with self.assertRaises(Notice):
            await self.bot.register(self.guild)
        self.bot.http.upsert_guild_command.assert_not_awaited()

    async def test_duplicate_card_rejected(self):
        e = await self.create()
        await self.svc.apply(e, 6, "abc", "")
        mid = self.svc.applicant(e, 6)["message"]
        self.http.messages[1900] = self.http.messages[mid]
        with self.assertRaises(Notice):
            await self.restore()

    async def test_last_seat_concurrent_clicks(self):
        import asyncio
        from unittest.mock import AsyncMock
        e = await self.create()
        e["capacity"] = 1
        await self.db.save(e)
        clicks = []
        for uid in (6, 7):
            await self.svc.apply(e, uid, "参加希望", "")
            a = self.svc.applicant(e, uid)
            clicks.append(NS(type=d.InteractionType.component, guild_id=1,
                             channel_id=self.ws.base["review"], user=self.admin,
                             data={"custom_id": f'{panels.PREFIX}approve:{e["id"]}:{uid}:1'},
                             message=NS(author=self.guild.me, id=a["message"]),
                             response=NS(defer=AsyncMock(), is_done=lambda: True),
                             edit_original_response=AsyncMock()))
        await asyncio.gather(*(self.bot.on_interaction(i) for i in clicks))
        self.assertEqual((await self.restore()).store.counts(e), (1, 1))
        self.assertEqual(sum(e["resources"]["role"] in self.http.roles[u] for u in (6,7)), 1)
        self.assertEqual(sum("定員" in i.edit_original_response.await_args.kwargs["content"]
                             for i in clicks), 1)

    async def test_old_form_cannot_write_after_reload(self):
        from unittest.mock import AsyncMock
        e = await self.create()
        callback = self.session.form_callback(["submit", e["id"]])
        latest = self.bot.bind(await self.restore())
        i = NS(guild_id=1, user=self.user, response=NS(is_done=lambda: False, send_message=AsyncMock()))
        await callback(i, ["名前", "備考"])
        self.assertIn("受付が更新", i.response.send_message.await_args.args[0])
        self.assertFalse(latest.db.applicants(e))

    async def test_uncertain_card_write_pauses_before_role_change(self):
        from unittest.mock import AsyncMock
        e = await self.create()
        await self.svc.apply(e, 6, "登録者", "")
        self.ws.review = AsyncMock(side_effect=TimeoutError)
        with self.assertRaises(TimeoutError):
            await self.svc.decide(e, 6, 1, "approve", 5)
        self.assertTrue(self.db.paused)
        self.assertNotIn(e["resources"]["role"], self.http.roles[6])
        self.assertEqual((await self.restore()).store.counts(e), (0, 1))

    async def test_no_implicit_role_grant_on_reload(self):
        e = await self.create()
        await self.svc.apply(e, 6, "登録者", "")
        await self.svc.decide(e, 6, 1, "approve", 5)
        self.http.roles[6].remove(e["resources"]["role"])
        fresh = await self.restore()
        await Service(fresh).repair()
        self.assertNotIn(e["resources"]["role"], self.http.roles[6])

    async def activate_welcome(self):
        self.ws = await self.restore()
        self.session = self.bot.bind(self.ws)
        self.svc = self.session.svc
        self.db = self.ws.store
        return self.ws.home("lobby")

    async def test_welcome_apply_and_decisions(self):
        from unittest.mock import AsyncMock
        from welcome import verify_welcome
        e = await self.create()
        ch = await self.activate_welcome()
        e = self.svc.event(e["id"])
        await verify_welcome(self.ws)
        entry = e["resources"]["entry"]
        self.assertNotIn(e["private"], str(self.http.messages[entry][1]["embed"].to_dict()))
        for uid, decision in ((7, "approve"), (8, "reject")):
            user = await self.guild.fetch_member(uid)
            self.assertFalse(self.ws.can_apply(user, self.ws.base["manage"], e))
            i = NS(user=user, guild_id=1, channel_id=ch.id,
                   message=NS(id=entry, author=self.guild.me), type=d.InteractionType.component,
                   data={"custom_id":f'{panels.PREFIX}apply:{e["id"]}'},
                   response=NS(send_modal=AsyncMock(), defer=AsyncMock(), is_done=lambda: True),
                   edit_original_response=AsyncMock())
            await self.bot.on_interaction(i)
            form = i.response.send_modal.await_args.args[0]
            parts = form.to_dict()["components"]
            for item, value in zip(parts, ["名簿用の名前", "本人の備考"]):
                item["component"]["value"] = value
            form._refresh(i, parts, {})
            await form.on_submit(i)
            i.response.defer.assert_awaited_once_with(ephemeral=True, thinking=True)
            a = self.svc.applicant(e, uid)
            self.assertEqual(a["state"], "pending")
            self.assertEqual(self.http.roles[uid], [])
            dest, data = self.http.messages[a["message"]]
            self.assertEqual(dest, self.ws.base["review"])
            self.assertIn("本人の備考", str(data["embed"].to_dict()))
            self.assertNotIn("本人の備考", str(self.http.messages[entry][1]["embed"].to_dict()))
            key = next(b.custom_id for b in data["view"].children if decision + ":" in b.custom_id)
            mod = NS(user=self.admin, guild_id=1, channel_id=dest, type=d.InteractionType.component,
                     message=NS(id=a["message"], author=self.guild.me), data={"custom_id":key},
                     response=NS(defer=AsyncMock(), is_done=lambda:True), edit_original_response=AsyncMock())
            await self.bot.on_interaction(mod)
            self.assertEqual(self.http.roles[uid], [e["resources"]["role"]] if decision == "approve" else [])
            i.data["custom_id"] = f'{panels.PREFIX}status:{e["id"]}'
            await self.bot.on_interaction(i)
            self.assertIn("承認済み" if decision == "approve" else "却下", i.edit_original_response.await_args.kwargs["content"])
        restored = await self.restore()
        self.assertEqual(restored.store.counts(e), (1, 0))
        self.assertEqual(restored.base["lobby"], ch.id)

    async def test_welcome_new_event_and_close(self):
        ch = await self.activate_welcome()
        e = await self.create()
        mid = e["resources"]["entry"]
        self.assertEqual(self.http.messages[mid][0], ch.id)
        await self.session.dispatch_action(NS(user=self.admin), ["close", e["id"]])
        self.assertTrue(self.http.messages[mid][1]["view"].children[0].disabled)
        with self.assertRaises(Notice):
            await self.session.dispatch_action(NS(user=await self.guild.fetch_member(7),channel_id=ch.id),
                                               ["submit", e["id"]], ["name",""])
        await self.session.dispatch_action(NS(user=self.admin), ["open", e["id"]])
        self.assertFalse(self.http.messages[mid][1]["view"].children[0].disabled)
        self.assertEqual((await self.restore()).store.get("events", e["id"])["resources"]["entry"], mid)

    async def test_welcome_refuses_unrelated_overwrites(self):
        ch = self.ws.home("lobby")
        self.http.channels[ch.id]["permission_overwrites"].append(
            dict(id=999, type=0, allow=2048, deny=0))
        with self.assertRaises(Notice):
            await self.restore()

    async def test_welcome_invite_never_gives_tester_role(self):
        ch = await self.activate_welcome()
        e, i = await self.invite_fixture()
        self.bot.http.request.return_value["channel"]["id"] = ch.id
        await self.bot.on_interaction(i)
        self.assertNotIn("role_ids", self.bot.http.request.await_args.kwargs["json"])
        self.assertIn("discord.gg/unittest", i.edit_original_response.await_args.kwargs["content"])

    async def test_folded_guide_payload_and_readback(self):
        from discord.http import handle_message_parameters
        from unittest.mock import AsyncMock
        from welcome import check_guide
        url = "https://example.org/privacy"
        with handle_message_parameters(**panels.welcome_guide(url)) as params:
            payload = params.payload
        self.assertIsNone(payload["content"])
        self.assertTrue(payload["flags"] & (1 << 15))
        intro, fold = payload["components"]
        self.assertEqual((intro["type"], fold["type"]), (10, 24))
        self.assertNotIn("お問い合わせ", intro["content"])
        item, = fold["items"]
        self.assertFalse(item["expanded"])
        notice, row = item["components"]
        self.assertIn(url, notice["content"])
        self.assertIn("削除", notice["content"])
        self.assertEqual(row["components"][0]["custom_id"], panels.PREFIX + "contact")
        channel = await self.activate_welcome()
        response = dict(payload, id=str(self.ws.base["guide"]), channel_id=str(channel.id),
                        author={"id": str(self.guild.me.id)})
        self.bot.http.get_message = AsyncMock(return_value=response)
        await check_guide(self.bot, self.ws, url)
        item["expanded"] = True
        with self.assertRaises(Notice):
            await check_guide(self.bot, self.ws, url)

    async def test_welcome_contact_from_collapsible(self):
        from unittest.mock import AsyncMock
        ch = await self.activate_welcome()
        mid = self.ws.base["guide"]
        guide = self.http.messages[mid][1]["view"].to_components()
        btn = guide[1]["items"][0]["components"][1]["components"][0]
        i = NS(guild_id=1, user=await self.guild.fetch_member(7), channel_id=ch.id,
               message=NS(id=mid, author=self.guild.me), type=d.InteractionType.component,
               data={"custom_id":btn["custom_id"]}, edit_original_response=AsyncMock(),
               response=NS(send_modal=AsyncMock(), defer=AsyncMock(), is_done=lambda:True))
        await self.bot.on_interaction(i)
        form = i.response.send_modal.await_args.args[0]
        fields = form.to_dict()["components"]
        fields[0]["component"]["value"] = "申請情報の訂正希望"
        form._refresh(i, fields, {})
        await form.on_submit(i)
        i.response.defer.assert_awaited_once_with(ephemeral=True, thinking=True)
        destination, message = list(self.http.messages.values())[-1]
        self.assertEqual(destination, self.ws.base["review"])
        self.assertEqual(message["embed"].description, "申請情報の訂正希望")
        self.assertNotIn("申請情報の訂正希望", str(guide))

    async def test_event_datetime_defaults_jst_and_rollovers(self):
        from datetime import datetime, timezone
        from model import next_event_date
        for now, expected in [
            ("2026-12-26T14:59", "2026/12/27 10:00"),
            ("2026-12-26T15:00", "2026/12/28 10:00"),
            ("2026-12-31T11:00", "2027/01/01 10:00"),
            ("2028-02-28T00:00", "2028/02/29 10:00"),
            ("2027-02-28T00:00", "2027/03/01 10:00"),
        ]:
            self.assertEqual(next_event_date(datetime.fromisoformat(now).replace(tzinfo=timezone.utc)), expected)
        with patch.object(panels, "next_event_date", return_value="2026/12/27 10:00"):
            fields = panels.event_form({}, None).to_dict()["components"]
        date = fields[1]["component"]
        self.assertEqual(date["value"], "2026/12/27 10:00")
        self.assertEqual((date["min_length"], date["max_length"]), (16, 16))
        self.assertEqual([row["component"]["required"] for row in fields], [True, True, True, False, False])

    async def test_new_copy_edit_and_retry_dates(self):
        from unittest.mock import AsyncMock
        e = await self.create()
        i = NS(guild_id=1, user=self.admin, response=NS(send_modal=AsyncMock()))
        with patch.object(panels, "next_event_date", return_value="2026/12/27 10:00"):
            for action in ("new", "copy", "edit"):
                await self.session.open_form(i, [action] if action == "new" else [action, e["id"]])
                form = i.response.send_modal.await_args.args[0]
                self.assertEqual(form.inputs[1].default,
                                 date_text(e["date"]) if action == "edit" else "2026/12/27 10:00")
                if action == "copy":
                    self.assertFalse(form.inputs[4].default)
        bad = ["変更案", "2027/02/30 12:45", "概要", "https://example.org", "限定情報"]
        ans = await self.session.dispatch_action(i, ["preview", e["id"], "0"], bad)
        self.assertIn("日時", ans["content"])
        self.assertNotIn("限定情報", ans["content"])
        button = ans["view"].children[0]
        parts = button.custom_id.removeprefix(panels.PREFIX).split(":")
        with self.assertRaises(Notice):
            await self.session.dispatch_action(i, ["publish", parts[1]])
        with self.assertRaises(Notice):
            self.session.draft(parts[1], 7)
        await self.session.open_form(i, parts)
        form = i.response.send_modal.await_args.args[0]
        self.assertEqual([item.default for item in form.inputs], bad)
        i.response.defer = AsyncMock()
        i.edit_original_response = AsyncMock()
        fixed = list(bad)
        fixed[1] = "2027/02/28 12:45"
        await form.submit(i, fixed)
        response = i.edit_original_response.await_args.kwargs
        confirm = response["view"].children[0].custom_id.removeprefix(panels.PREFIX).split(":")
        self.assertEqual(self.svc.event(e["id"])["name"], e["name"])
        await self.session.dispatch_action(i, confirm)
        self.assertEqual(len(self.db.all("events")), 1)
        self.assertEqual(self.svc.event(e["id"])["date"], when(fixed[1]))

    async def test_bad_link_reopens_new_event_without_publish(self):
        from unittest.mock import AsyncMock
        i = NS(user=self.admin, response=NS(send_modal=AsyncMock()))
        values = ["交流会", "2027/03/01 15:00", "概要", "http://example.org", ""]
        result = await self.session.dispatch_action(i, ["preview"], values)
        self.assertIn("https://", result["content"])
        parts = result["view"].children[0].custom_id.removeprefix(panels.PREFIX).split(":")
        await self.session.open_form(i, parts)
        self.assertEqual([v.default or "" for v in i.response.send_modal.await_args.args[0].inputs], values)
        self.assertEqual(self.db.all("events"), [])

    async def test_upgrade_without_any_old_resources(self):
        import records
        e = await self.create()
        await self.svc.apply(e, 6, "参加者", "非公開の備考")
        await self.svc.decide(e, 6, 1, "approve", 5)
        await self.svc.apply(e, 7, "未承認", "")
        await self.svc.decide(e, 7, 1, "hold", 5)
        await self.svc.apply(e, 8, "審査前", "")
        b = self.ws.base
        original = (await self.restore()).store.applicants(e)
        old = self.http.messages[b["panel"]][1]["embed"]
        old.set_footer(text=records.line("受付設定 v1", 0, 1, b["bot"], b["admin"], 9001, b["root"],
                                         b["manage"], b["review"], 9002, b["audit"], 9003, b["lobby"], b["guide"]))
        post = self.http.messages[e["resources"]["dashboard"]][1]["embeds"][0]
        fields = post.footer.text.split()
        entry = fields.pop()
        post.set_footer(text=" ".join(fields + ["9004", entry]))
        ws = await self.restore()
        self.assertEqual(ws.base["lobby"], b["lobby"])
        self.assertEqual(ws.store.get("events", e["id"])["resources"], e["resources"])
        self.assertEqual(original, ws.store.applicants(e))
        await ws.update_panel(ws.store.get("events",e["id"]))
        await ws.index_panel()
        latest = await self.restore()
        self.assertEqual(latest.store.applicants(e), original)
        self.assertEqual(latest.store.counts(e), (1,2))
        self.assertNotIn("9002", self.http.messages[b["panel"]][1]["embed"].footer.text)
        self.assertNotIn("9004", self.http.messages[e["resources"]["dashboard"]][1]["embeds"][0].footer.text)
        await Service(latest).decide(latest.store.get("events", e["id"]), 7, 2, "approve", 5)
        self.assertEqual(self.http.roles[7], [e["resources"]["role"]])
        self.assertEqual(self.http.roles[6], [e["resources"]["role"]])
        self.assertEqual(self.http.roles[8], [])

    async def test_no_auto_publication_for_legacy_private_workspace(self):
        import records
        b = self.ws.base
        card = self.http.messages[b["panel"]][1]["embed"]
        card.set_footer(text=records.line("受付設定 v1", 0, 0, b["bot"], b["admin"], 9001, b["root"],
                                         b["manage"], b["review"], 9002, b["audit"], 9003, b["lobby"]))
        with self.assertRaises(Notice):
            await self.restore()

    async def test_lobby_only_one_entry_and_old_button_ignored(self):
        from unittest.mock import AsyncMock
        e = await self.create()
        lobby = self.ws.base["lobby"]
        posts = [mid for mid, (dest, body) in self.http.messages.items() if dest == lobby]
        self.assertEqual(posts, [self.ws.base["guide"], e["resources"]["entry"]])
        self.assertFalse(any(c.name == "受付" for c in self.guild.channels))
        self.assertFalse(any(r.name == "イベント受付テスター" for r in self.guild.roles))
        i = NS(user=self.user, guild_id=1, channel_id=9002, type=d.InteractionType.component,
               data={"custom_id":f'{panels.PREFIX}apply:{e["id"]}'},
               message=NS(author=self.guild.me, id=9004),
               response=NS(send_modal=AsyncMock(), send_message=AsyncMock()))
        await self.bot.on_interaction(i)
        i.response.send_modal.assert_not_awaited()
        i.channel_id = lobby
        await self.bot.on_interaction(i)
        i.response.send_modal.assert_not_awaited()
        i.response.send_message.assert_awaited_once()
        self.assertFalse(self.db.applicants(e))
