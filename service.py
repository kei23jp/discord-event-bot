"""Serialized, retryable event and membership changes."""
from time import time
from model import require, check_request, decision, accepting


class Service:
    def __init__(self, workspace):
        self.ws, self.db = workspace, workspace.store

    def event(self, key):
        e = self.db.get("events", key)
        require(e and e["phase"] != "building", "イベントはまだ準備中です。")
        return e

    def applicant(self, e, user):
        return self.db.get("apply:" + e["id"], user)

    async def publish(self, draft, actor):
        require(draft["owner"] == actor, "作成者だけが確定できます。")
        saved = self.db.get("events", draft["id"])
        if not saved:
            require(not draft.get("editing"), "対象のイベントがありません。")
            draft.pop("expires", None)
            await self.db.save(draft)
            await self.db.log(actor, draft["id"], "create")
            await self.ws.provision(draft)
        else:
            require(draft.get("editing") and saved["phase"] not in ("building", "archived") and
                    saved["rev"] == draft["rev"], "古いプレビューです。管理画面から開き直してください。")
            for key in ("name", "date", "summary", "link", "private"):
                saved[key] = draft[key]
            await self.change(saved, actor, "edit")

    async def change(self, e, actor, action):
        e["rev"] += 1
        e["dirty"] = True
        await self.db.save(e)
        await self.db.log(actor, e["id"], action)
        await self.sync(e)

    async def sync(self, e):
        if e.get("archiving"):
            await self.ws.archive(e)
            for a in self.db.applicants(e):
                if a["state"] == "approved" and not a.get("released"):
                    await self.ws.assign(e, a["user"], False)
                    a["released"] = True
                    await self.db.save_app(e, a)
            e.update(phase="archived", archiving=False)
            await self.db.save(e)
        elif e["phase"] != "archived":
            await self.ws.update_info(e)
        await self.ws.refresh(e)
        e["dirty"] = False
        await self.db.save(e)

    async def apply(self, e, user, name, note):
        previous = self.applicant(e, user)
        now = int(time())
        check_request(e, previous, now)
        require(not self.db.full(e), "定員に達しました。")
        require(name.strip(), "照合用の名前を入力してください。")
        a = dict(user=user, name=name, note=note, created=now, updated=now,
                 message=previous.get("message") if previous else None,
                 version=previous["version"] + 1 if previous else 1, state="pending", dirty=True)
        await self.db.save_app(e, a)
        await self.db.log(user, e["id"], "apply", user)
        await self.sync_app(e, a)

    async def decide(self, e, user, version, action, actor):
        require(e["phase"] != "archived" and not e.get("archiving"), "終了したイベントです。")
        a = self.applicant(e, user)
        require(a and a["version"] == version, "この申請は更新済みです。")
        if action == "retry":
            require(a["dirty"], "処理済みです。")
            await self.sync_app(e, a)
            return
        if action == "cancel":
            require(user == actor, "本人だけが辞退できます。")
        target = decision(a["state"], action)
        if target == "approved":
            require(not self.db.full(e), "定員に達しました。")
            a["state"] = "granting"
        elif a["state"] in ("approved", "granting"):
            a["state"] = "removing"
        else:
            a["state"] = target
        a.update(target=target, actor=actor, updated=int(time()), dirty=True, version=version+1)
        await self.db.save_app(e, a)
        await self.db.log(actor, e["id"], action, user)
        await self.sync_app(e, a)

    async def sync_app(self, e, a):
        if a["state"] in ("granting", "removing"):
            await self.ws.assign(e, a["user"], a["state"] == "granting")
            a["state"] = a["target"]
            await self.db.save_app(e, a)
        if e["phase"] != "archived":
            await self.ws.refresh(e)
            await self.db.save(e)
        a["dirty"] = False
        await self.db.save_app(e, a)

    async def repair(self):
        for e in self.db.all("events"):
            if e["phase"] == "building":
                await self.ws.provision(e)
            elif e.get("dirty"):
                await self.sync(e)
            for a in self.db.applicants(e):
                if a.get("dirty"):
                    await self.sync_app(e, a)

    async def tick(self, e, now):
        if e["phase"] in ("building", "archived") or e.get("archiving") or e.get("dirty"):
            return
        if e["phase"] == "open" and not accepting(e, now):
            e["phase"] = "closed"
            await self.change(e, 0, "deadline")
        if e["reminder"] and e.get("sent") != e["date"] and 0 < e["date"] - now <= 86400:
            await self.ws.remind(e)
            e["sent"] = e["date"]
            await self.db.save(e)
