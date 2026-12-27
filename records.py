"""Read and write the bot's own Discord cards. Only the private cards carry metadata."""
import re
import discord as d
from model import Store, require, STATES, PHASES
import panels

HOME = "受付設定 v2"
EVENT = "イベント v1"
APP = "申請 v1"
HOME_KEYS = "bot admin root manage review lobby audit guide".split()
EVENT_KEYS = "owner date rev capacity deadline reminder sent dirty archiving".split()
RES_KEYS = "role category info chat notice entry".split()
APP_KEYS = "user created updated version actor dirty released".split()
BROKEN = "管理記録の件数・内容を確認できません。重複作成と誤承認を防ぐため操作を停止しました。"


def marker(guild, public=True):
    return f"イベント受付 | {guild.me.id} | {guild.id} | {'public' if public else 'test'} | "


def locate(guild, public=True):
    prefix = marker(guild, public)
    candidates = [c for c in guild.text_channels if (c.topic or "").startswith(prefix)]
    require(len(candidates) <= 1, "イベント管理の識別情報が重複しています。")
    if candidates:
        ch = candidates[0]
        panel = ch.topic[len(prefix):]
        require(panel.isdecimal(), BROKEN)
        return ch, int(panel)


def numbers(row, keys):
    return [int(row.get(key) or 0) for key in keys]


def line(label, *parts):
    return label + " ｜ " + " ".join(map(str, parts))


def parse(msg, label):
    if msg.embeds:
        text = msg.embeds[0].footer.text or ""
        if text.startswith(label + " ｜ "):
            return text.split(" ｜ ", 1)[1].split()


def config_card(base, count):
    lobby = base["lobby"]
    card = d.Embed(title="イベント管理", colour=0x207568,
                   description=f'受付は <#{lobby}>（公開・閲覧とボタン操作のみ）です。\n'
                               f'申請は <#{base["review"]}> で審査してください。操作履歴は <#{base["audit"]}> に残ります。\n'
                               'この投稿と各管理カードは復元に使います。削除しないでください。')
    card.set_footer(text=line(HOME, count, *numbers(base, HOME_KEYS)))
    return dict(content=None, embed=card, view=panels.buttons(
        ("イベントを追加", panels.G, "new"), ("未完了の処理を再試行", panels.S, "repair")))


def event_card(e, store):
    data = panels.admin(e, store.counts(e))
    card = data.pop("embed")
    card.set_footer(text=line(EVENT, e["id"], e["phase"], len(store.applicants(e)),
                              *numbers(e, EVENT_KEYS), *numbers(e["resources"], RES_KEYS)))
    if e["phase"] == "building":
        data["view"] = None
    data["embeds"] = [card]
    if e["private"]:
        data["embeds"].append(panels.limited(e))
    return data


def review_card(e, a):
    data = panels.review(e, a)
    data["embed"].set_footer(text=line(APP, e["id"], a["state"], a.get("target") or "-",
                                       *numbers(a, APP_KEYS)))
    return data


def decode_event(msg, parts):
    key, phase, count, *values = parts
    require(phase in PHASES and re.fullmatch("[0-9a-f]{16}", key), BROKEN)
    keys = RES_KEYS + (["welcome_entry"] if len(values) == len(EVENT_KEYS) + len(RES_KEYS) + 1 else [])
    meta = dict(zip(EVENT_KEYS + keys, map(int, values), strict=True))
    resources = {k: meta.pop(k) for k in keys}
    resources = {k: v for k, v in resources.items() if v}
    resources["dashboard"] = msg.id
    if phase != "building":
        require(all(k in resources for k in RES_KEYS), BROKEN)
    card = msg.embeds[0]
    fields = {f.name: f.value for f in card.fields}
    require(card.title and card.description and len(msg.embeds) in (1, 2), BROKEN)
    return dict(meta, id=key, phase=phase, resources=resources, name=card.title,
                summary=card.description, link=fields.get("募集ページ", ""),
                private=msg.embeds[1].description if len(msg.embeds) == 2 else ""), int(count)


def decode_app(msg, parts):
    key, state, target, *values = parts
    require(state in STATES and (target in STATES or target == "-"), BROKEN)
    fields = {f.name: f.value for f in msg.embeds[0].fields}
    meta = dict(zip(APP_KEYS, map(int, values), strict=True))
    if target != "-":
        meta["target"] = target
    # review() escapes Markdown, including all literal backslashes, exactly once.
    def unescape(text):
        return re.sub(r"\\(.)", r"\1", text)
    return key, dict(meta, state=state, message=msg.id,
                     name=unescape(fields["ツイプラ登録名・X ID"]), note=unescape(fields.get("備考", "")))


def read_home(msg, manage):
    parts = parse(msg, HOME)
    if parts:
        total, *values = map(int, parts)
        base = dict(zip(HOME_KEYS, values, strict=True))
    else:
        # Only an already-public v1 installation can be upgraded. Never expose
        # a private-only test server just because its bot was updated.
        legacy = parse(msg, "受付設定 v1")
        require(legacy, BROKEN)
        public, total, *values = map(int, legacy)
        keys = "bot admin tester root manage review lobby audit guide welcome".split()
        if len(values) == len(keys) + 1:
            keys.append("welcome_guide")
        old = dict(zip(keys, values, strict=True))
        if not public:
            require(old.get("welcome_guide") and old["welcome"] and old["welcome"] != old["lobby"],
                    "旧版の検証専用受付は自動公開できません。")
            old.update(lobby=old["welcome"], guide=old["welcome_guide"])
        base = {k:old[k] for k in HOME_KEYS}
    require(base["bot"] == manage.guild.me.id and base["manage"] == manage.id and
            len({base[k] for k in ("manage", "review", "lobby", "audit")}) == 4, BROKEN)
    base.update(panel=msg.id, admin=base["admin"] or None)
    return base, total


async def restore(guild):
    from workspace import Workspace
    locations = [loc for loc in (locate(guild), locate(guild, False)) if loc]
    if not locations:
        return None
    require(len(locations) == 1, "受付の設定が重複しています。")
    manage, panel_id = locations[0]
    msg = await manage.fetch_message(panel_id)
    require(msg.author.id == guild.me.id, BROKEN)
    base, total = read_home(msg, manage)
    store = Store()
    store.put("config", "home", base)
    ws = Workspace(guild, store, base["admin"])
    await ws.verify_setup()
    expected = {}
    async for msg in ws.home("manage").history(limit=None, oldest_first=True):
        if msg.author.id != guild.me.id:
            continue
        parts = parse(msg, EVENT)
        if parts:
            e, count = decode_event(msg, parts)
            ids = e["resources"]
            if ids.get("welcome_entry"):
                ids["entry"] = ids.pop("welcome_entry")
            if ids.get("entry") and e["phase"] != "archived":
                posted = await ws.home("lobby").fetch_message(ids["entry"])
                require(posted.author.id == guild.me.id and any(
                    getattr(b, "custom_id", None) == panels.PREFIX + "apply:" + e["id"]
                    for row in posted.components for b in row.children), BROKEN)
            require(e["id"] not in expected, BROKEN)
            expected[e["id"]] = count
            store.put("events", e["id"], e)
    require(len(expected) >= total, BROKEN)
    async for msg in ws.home("review").history(limit=None, oldest_first=True):
        if msg.author.id != guild.me.id:
            continue
        parts = parse(msg, APP)
        if parts:
            key, a = decode_app(msg, parts)
            kind = "apply:" + key
            require(key in expected and not store.get(kind, a["user"]), BROKEN)
            store.put(kind, a["user"], a)
    for e in store.all("events"):
        if e["phase"] != "archived":
            require(len(store.applicants(e)) >= expected[e["id"]], BROKEN)
            if e["phase"] != "building" and not e.get("archiving"):
                await ws.verify_event(e)
    return ws
