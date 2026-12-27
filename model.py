"""Data and rules for one Discord guild. All mutations run under the bot's lock."""
from datetime import datetime, timezone, timedelta
from copy import deepcopy
from urllib.parse import urlsplit
from uuid import uuid4

JST = timezone(timedelta(hours=9))
STATES = dict(pending="承認待ち", held="保留", approved="承認済み", rejected="却下",
              cancelled="辞退", revoked="承認取消", granting="付与待ち", removing="解除待ち")
PHASES = dict(building="準備中", open="受付中", closed="受付終了", archived="終了")


class Notice(Exception):
    """Safe to show only to the person operating the button."""


def require(condition, text):
    if not condition:
        raise Notice(text)


def when(text):
    try:
        return int(datetime.strptime(text.strip().replace("-", "/"), "%Y/%m/%d %H:%M")
                   .replace(tzinfo=JST).timestamp())
    except (ValueError, OverflowError, OSError):
        raise Notice("日時は日本時間で 2027/02/14 10:00 の形式で入力してください。")


def date_text(timestamp):
    return datetime.fromtimestamp(timestamp, JST).strftime("%Y/%m/%d %H:%M")


def next_event_date(now=None):
    today = (now.astimezone(JST) if now is not None else datetime.now(JST)).date()
    return (today + timedelta(days=1)).strftime("%Y/%m/%d 10:00")


def details(name, date, summary, link, private):
    name, summary, link, private = (s.strip() for s in (name, summary, link, private))
    require(0 < len(name) <= 70 and 0 < len(summary) <= 1200 and len(private) <= 1200,
            "イベント名と公開用の概要は必須です。")
    if link:
        try:
            url = urlsplit(link)
            ok = (url.scheme == "https" and url.hostname and not url.username
                  and not any(c.isspace() or c in '<>\\' for c in link) and len(link) <= 400)
        except ValueError:
            ok = False
        require(ok, "募集ページは https:// から始まるURLで入力してください。")
    return dict(name=name, date=when(date), summary=summary, link=link, private=private)


def new_event(fields, owner, key=None):
    return dict(**fields, id=key or uuid4().hex[:16], owner=owner, phase="building",
                rev=0, capacity=0, deadline=0, reminder=False, resources={})


def accepting(event, now):
    return event["phase"] == "open" and (not event["deadline"] or now < event["deadline"])


def check_request(event, previous, now):
    require(accepting(event, now), "このイベントの受付は終了しました。")
    require(not previous or previous["state"] == "cancelled",
            "申請はすでに記録されています。「状況確認」をご利用ください。")
    if previous:
        require(now - previous["updated"] >= 60, "再申請は辞退から1分後にできます。")


def decision(state, action):
    if action == "cancel" and state in ("approved", "held", "pending", "granting"):
        return "cancelled"
    if action == "revoke" and state in ("approved", "granting"):
        return "revoked"
    if state in ("pending", "held") and action in ("approve", "reject", "hold"):
        return {"approve": "approved", "reject": "rejected", "hold": "held"}[action]
    raise Notice("すでに処理済みです。現在の状態を確認してください。")


class Store:
    """Per-guild memory index. Discord cards are the only durable records."""
    def __init__(self):
        self.rows = {}
        self.writer = None
        self.paused = False

    def get(self, kind, key):
        return deepcopy(self.rows.get(kind, {}).get(str(key)))

    def all(self, kind):
        return deepcopy(list(self.rows.get(kind, {}).values()))

    def put(self, kind, key, value):
        self.rows.setdefault(kind, {})[str(key)] = deepcopy(value)

    def check(self):
        require(not self.paused, "管理記録に欠落または通信エラーがあります。管理者は /setup で再確認してください。")

    async def write(self, fn, *args):
        self.check()
        try:
            await fn(*args)
        except Exception:
            # A failed HTTP request may have reached Discord. Never write stale state.
            self.paused = True
            raise

    async def save(self, event):
        first = not self.get("events", event["id"])
        if self.writer:
            await self.write(self.writer.update_panel, event)
        self.put("events", event["id"], event)
        if first and self.writer:
            await self.write(self.writer.index_panel)

    async def save_app(self, event, app):
        if self.writer:
            await self.write(self.writer.review, event, app)
        self.put("apply:" + event["id"], app["user"], app)

    async def log(self, actor, event, action, member=None):
        if self.writer:
            await self.write(self.writer.audit, actor, event, action, member)

    def applicants(self, event):
        return self.all("apply:" + event["id"])

    def counts(self, event):
        rows = self.applicants(event)
        return (sum(a["state"] in ("approved", "granting", "removing") for a in rows),
                sum(a["state"] in ("pending", "held") for a in rows))

    def full(self, event):
        return bool(event["capacity"] and self.counts(event)[0] >= event["capacity"])
