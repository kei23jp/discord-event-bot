"""Discord views. Public posts deliberately never receive private fields."""
import discord as d
from time import time
from model import PHASES, STATES, date_text, accepting, next_event_date

P = d.ButtonStyle.primary
S = d.ButtonStyle.secondary
G = d.ButtonStyle.success
R = d.ButtonStyle.danger
PREFIX = "event_entry:"


def privacy_notice(policy_url=None):
    msg = ("**イベント受付と個人情報の取り扱い**\n"
           "参加申請を送ると、DiscordのユーザーID、申告名またはXのID、任意の備考、申請日時・審査結果を"
           "名簿照合と参加権限の管理に使用します。管理者が承認すると、その回の参加者ロールが付きます。\n"
           "申請はこのサーバーの運営限定チャンネルに記録します。Botは処理のため一時的にメモリに保持します。操作した管理者のIDと日時も記録します。"
           "辞退・終了だけでは記録は消えません。不要になった記録は運営が削除します。"
           "外部サービスへの自動送信や広告利用は行いません。\n"
           "パスワードや住所、健康・決済情報は入力しないでください。"
           "訂正、削除、問題の報告は下のボタンから運営に送れます。"
           "問い合わせ内容とDiscord IDは運営限定チャンネルに届きます。")
    if policy_url:
        msg += f"\n[プライバシーポリシー]({policy_url})"
    return dict(content=msg, view=buttons(("訂正・削除依頼／問題の報告", P, "contact")))


def buttons(*items):
    # Routing uses custom_id in on_interaction, including after a restart.
    view = d.ui.View(timeout=60)
    for label, style, key, *disabled in items:
        view.add_item(d.ui.Button(label=label, style=style, custom_id=PREFIX + key,
                                  disabled=bool(disabled and disabled[0])))
    return view


def overview(e, *, private=False, preview=False):
    card = d.Embed(title=e["name"], description=e["summary"], colour=0x207568)
    card.add_field(name="開催日時（日本時間）", value=date_text(e["date"]))
    if not preview:
        card.add_field(name="募集状況", value=PHASES[e["phase"]])
    if e.get("capacity"):
        card.add_field(name="定員", value=f'{e["capacity"]}名')
    if e.get("deadline"):
        card.add_field(name="申請期限（日本時間）", value=date_text(e["deadline"]))
    if private:
        card.set_footer(text="参加者限定")
    elif e["link"]:
        card.add_field(name="募集ページ", value=e["link"], inline=False)
    return card


def limited(e):
    return d.Embed(title="承認後のご案内", description=e["private"] or "追加の案内はありません。",
                   colour=0x5A589B)


class WelcomeGuide(d.ui.LayoutView):
    """discord.py 2.7.1 has LayoutView but no native Collapsible (type 24)."""
    def __init__(self, policy_url=None):
        super().__init__(timeout=None)
        self.add_item(d.ui.TextDisplay(
            "## ようこそ！\n"
            "参加したいイベントの「参加申請」を押してください。\n"
            "管理者が承認すると、専用チャンネルが表示されます。審査結果は「状況確認」で確認できます。"))
        self.notice = (
            "参加確認と権限管理のため、DiscordのユーザーID、登録名またはXのID、備考、申請日時、審査結果と操作履歴を"
            "このサーバーの運営限定チャンネルに記録します。Bot独自の外部データベースには保存しません。\n"
            "辞退やイベント終了だけでは記録は消えません。不要になった記録は運営が削除します。\n"
            "訂正・削除の依頼や問題の報告は「お問い合わせ」からお送りください。内容とDiscord IDは運営だけに届きます。")
        if policy_url and policy_url.startswith("https://"):
            self.notice += f"\n[プライバシーポリシー]({policy_url})"

    def to_components(self):
        # Opening the item is local to the reader. Only the nested contact button
        # dispatches an interaction, handled by GuildSession.on_interaction.
        return [*super().to_components(), {
            "type": 24,
            "items": [{
                "label": "申請情報の取り扱いについて",
                "expanded": False,
                "components": [
                    {"type": 10, "content": self.notice},
                    {"type": 1, "components": [
                        {"type": 2, "style": S.value, "label": "お問い合わせ",
                         "custom_id": PREFIX + "contact"}
                    ]},
                ]
            }]
        }]


def welcome_guide(policy_url=None):
    # Clear the former text when upgrading an existing message to Components V2.
    return dict(content=None, view=WelcomeGuide(policy_url))


def public(e, accepting):
    k = e["id"]
    end = e["phase"] == "archived"
    card = overview(e)
    card.set_footer(text="管理者の承認後に専用チャンネルが表示されます。")
    return dict(embed=card, view=buttons(
        ("参加申請", P, f"apply:{k}", not accepting),
        ("状況確認", S, f"status:{k}"), ("キャンセル", R, f"cancel:{k}", end)))


def admin(e, counts):
    k, phase = e["id"], e["phase"]
    card = overview(e)
    card.add_field(name="参加状況", value=f"承認・処理中 {counts[0]}名　審査待ち {counts[1]}名",
                   inline=False)
    items = []
    if phase != "archived":
        full = bool(e["capacity"] and counts[0] >= e["capacity"])
        inactive = not accepting(e, time())
        items.append(("個別招待（1回）", S, f"invite:{k}", full or inactive))
        items.append(("ツイプラ掲載手順", P, f"guide:{k}"))
        card.set_footer(text="ツイプラ用の招待はDiscordで手動作成。申請期限は「定員・締切・通知」で設定します。")
    items += [("複製", S, f"copy:{k}"), ("申請一覧", S, f"list:{k}:0")]
    if phase != "archived":
        items += [("編集", P, f"edit:{k}"), ("定員・締切・通知", S, f"options:{k}"),
                  ("受付終了" if phase == "open" else "受付再開", S,
                   f"close:{k}" if phase == "open" else f"open:{k}"),
                  ("アーカイブ", R, f"archive:{k}")]
    return dict(embed=card, view=buttons(*items))


def review(e, a):
    key = f'{e["id"]}:{a["user"]}:{a["version"]}'
    state = a["state"]
    card = d.Embed(title=e["name"], colour=0x456AC9,
                   description=f'<@{a["user"]}>  ·  {a["user"]}\n<t:{a["created"]}:f>')
    card.add_field(name="ツイプラ登録名・X ID", value=d.utils.escape_markdown(a["name"], ignore_links=False))
    if a["note"]:
        card.add_field(name="備考", value=d.utils.escape_markdown(a["note"], ignore_links=False), inline=False)
    card.add_field(name="状態", value=STATES[state], inline=False)
    if a.get("actor"):
        card.add_field(name="最終操作", value=f'<@{a["actor"]}> · <t:{a["updated"]}:f>')
    actions = []
    if state in ("pending", "held"):
        actions = [("承認", G, "approve:" + key), ("保留", S, "hold:" + key, state == "held"),
                   ("却下", R, "reject:" + key)]
    elif state == "approved":
        actions = [("承認取消", R, "revoke:" + key)]
    elif state in ("granting", "removing"):
        actions = [("再試行", P, "retry:" + key)]
        if state == "granting":
            actions.append(("承認取消", R, "revoke:" + key))
    return dict(embed=card, view=buttons(*actions) if actions and e["phase"] != "archived" else None)


def roster(e, rows, page):
    pages = max(1, (len(rows) + 9) // 10)
    page = max(0, min(pages - 1, page))
    lines = [f'**{STATES[a["state"]]}**　<@{a["user"]}>　{d.utils.escape_markdown(a["name"][:50])}'
             for a in rows[page*10:page*10+10]]
    card = d.Embed(title=e["name"] + "｜申請一覧", description="\n".join(lines) or "まだ申請はありません。")
    card.set_footer(text=f"{page+1} / {pages}")
    key = "list:" + e["id"]
    return dict(embed=card, view=buttons(("前へ", S, f"{key}:{page-1}", page == 0),
                                         ("次へ", S, f"{key}:{page+1}", page+1 == pages)))


class Form(d.ui.Modal):
    def __init__(self, title, fields, submit):
        super().__init__(title=title, timeout=900)
        self.submit = submit
        self.inputs = []
        for label, limit, required, default, hint, *minimum in fields:
            entry = d.ui.TextInput(style=d.TextStyle.paragraph if limit > 400 else d.TextStyle.short,
                                   min_length=minimum[0] if minimum else None,
                                   max_length=limit, required=required, default=default or None,
                                   placeholder=hint)
            self.inputs.append(entry)
            self.add_item(d.ui.Label(text=label, component=entry))

    async def on_submit(self, interaction):
        await self.submit(interaction, [item.value.strip() for item in self.inputs])


def event_form(e, submit):
    if "date_input" in e:
        initial = e["date_input"]
    elif e.get("date") is not None:
        initial = date_text(e["date"])
    else:
        initial = next_event_date()
    return Form("イベントの概要", [
        ("イベント名", 70, True, e.get("name"), "第1回 サバゲー交流会"),
        ("開催日時（日本時間・YYYY/MM/DD HH:MM）", 16, True, initial, "2027/02/14 10:00", 16),
        ("公開用の概要", 1200, True, e.get("summary"), "集合場所などの限定情報は最後の欄へ"),
        ("募集ページURL", 400, False, e.get("link"), "https://twipla.jp/..."),
        ("参加者限定の案内", 1200, False, e.get("private"), "集合場所・入場方法など"),
    ], submit)


def apply_form(submit):
    return Form("参加申請", [
        ("ツイプラ登録名またはXのID", 80, True, "", "名簿と照合できる名前"),
        ("備考（任意）", 500, False, "", "住所・健康情報・パスワード等は入力しないでください"),
    ], submit)


def support_form(submit):
    return Form("運営への連絡（IDと内容が届きます）", [
        ("依頼・報告内容", 500, True, "", "対象のイベントと依頼内容を記載。機密・健康情報は入力しないでください"),
    ], submit)


def option_form(e, submit):
    return Form("受付の設定", [
        ("定員（空欄で無制限）", 5, False, str(e["capacity"] or ""), "30"),
        ("申請期限（日本時間・空欄で期限なし）", 16, False,
         date_text(e["deadline"]) if e["deadline"] else "", "2027/02/13 18:00"),
        ("開催24時間前の案内（あり／なし）", 2, True, "あり" if e["reminder"] else "なし", None),
    ], submit)
