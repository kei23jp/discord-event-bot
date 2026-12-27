"""Audit the single welcome channel and optionally update its guide."""
import argparse
import asyncio
import os
import panels
import discord as d
from dotenv import dotenv_values

from bot import ROOT, safe_error
from model import require, accepting
from time import time
from records import restore
from trial import fetch_workspace, sample_member


async def verify_welcome(ws):
    ch = ws.home("lobby")
    ordinary = sample_member(ws.guild, [])
    perms = ch.permissions_for(ordinary)
    require(perms.view_channel and perms.read_message_history and not any((
        perms.send_messages, perms.send_messages_in_threads, perms.add_reactions,
        perms.create_public_threads, perms.create_private_threads, perms.attach_files)),
        "一般参加者の閲覧・投稿設定が不正です。")
    for name in ("manage", "audit", "review"):
        require(not ws.home(name).permissions_for(ordinary).view_channel, "運営用チャンネルの公開範囲が不正です。")
    print(ws.guild.name, "ようこそ 閲覧・履歴可、投稿・添付・スレッド不可。運営用チャンネルは非公開")
    for e in ws.store.all("events"):
        if e["phase"] != "open" or e.get("archiving"):
            continue
        ids = e["resources"]
        msg = await ch.fetch_message(ids["entry"])
        controls = {b.custom_id: b.disabled for row in msg.components for b in row.children}
        disabled = not accepting(e, time()) or ws.store.full(e)
        require(msg.author.id == ws.guild.me.id and len(msg.embeds) == 1 and
                msg.embeds[0].description == e["summary"] and
                controls == {f'event_entry:{key}:{e["id"]}': disabled if key == "apply" else False
                             for key in ("apply", "status", "cancel")}, "公開カードの確認に失敗しました。")
        require(ws.can_apply(ordinary, ch.id, e), "一般参加者が申請できません。")
        approved = sample_member(ws.guild, [ids["role"]])
        for key in ("info", "chat"):
            target = ws.channel(ids[key])
            require(not target.permissions_for(ordinary).view_channel and
                    target.permissions_for(approved).view_channel, "イベントの公開範囲を確認してください。")
        print("申請・状況確認・キャンセルを確認。申請ボタン有効", not disabled, msg.jump_url)


async def check_guide(client, ws, policy_url, update=False):
    channel = ws.home("lobby")
    mid = ws.base["guide"]
    # The high-level parser skips type 24. Inspect the complete Discord response.
    raw = await client.http.get_message(channel.id, mid)
    require(int(raw["author"]["id"]) == client.user.id and int(raw["channel_id"]) == channel.id
            and int(raw["id"]) == mid and not raw.get("attachments") and not raw.get("embeds"),
            "案内投稿の送信元、添付ファイル、埋め込みを確認してください。")
    layout = panels.welcome_guide(policy_url)
    expected = layout["view"].to_components()
    if update:
        require(any(c["type"] == 24 or (c["type"] == 1 and any(
            b.get("custom_id") == panels.PREFIX + "privacy" for b in c["components"]))
            for c in raw["components"]), "対象が既存の受付案内ではありません。")
        await channel.get_partial_message(mid).edit(**layout, allowed_mentions=d.AllowedMentions.none())
        raw = await client.http.get_message(channel.id, mid)
    rows = raw["components"]
    require(raw["flags"] & (1 << 15) and not raw.get("content") and
            [r["type"] for r in rows] == [10, 24] and rows[0]["content"] == expected[0]["content"]
            and len(rows[1]["items"]) == 1, "折りたたみ案内が見つかりません。")
    item = rows[1]["items"][0]
    wanted = expected[1]["items"][0]
    require(not item.get("expanded", False) and item["label"] == wanted["label"] and
            [r["type"] for r in item["components"]] == [10, 1] and
            item["components"][0]["content"] == wanted["components"][0]["content"],
            "折りたたみの初期状態または内容が違います。")
    button, = item["components"][1]["components"]
    require(button["type"] == 2 and not button.get("disabled") and
            button["custom_id"] == panels.PREFIX + "contact" and button["label"] == "お問い合わせ",
            "問い合わせボタンを確認できません。")
    print("初期状態は閉じた案内・内部の問い合わせボタンを確認しました。",
          f"https://discord.com/channels/{ws.guild.id}/{channel.id}/{mid}")


async def run(args):
    cfg = dotenv_values(ROOT / ".env", encoding="utf-8-sig", interpolate=False)
    policy_url = os.environ.get("DISCORD_PRIVACY_URL", cfg.get("DISCORD_PRIVACY_URL"))
    gid = int(cfg["DISCORD_GUILD_ID"])
    cid = int(cfg.get("DISCORD_WELCOME_CHANNEL_ID") or 0)
    async with d.Client(intents=d.Intents.none(), allowed_mentions=d.AllowedMentions.none()) as client:
        await client.login(cfg.get("DISCORD_TOKEN") or cfg["DISCORD_BOT_TOKEN"])
        guild = await fetch_workspace(client, gid)
        ws = await restore(guild)
        require(ws and (not cid or ws.base["lobby"] == cid), "保存済みの案内先が一致しません。")
        await check_guide(client, ws, policy_url, args.update_guide)
        await verify_welcome(ws)


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--update-guide", action="store_true")
    args = parser.parse_args()
    try:
        asyncio.run(run(args))
    except Exception as err:
        import traceback
        if isinstance(err, d.HTTPException) and err.status == 400:
            print(err.text[:700])
        print(safe_error(err), [(f.name, f.lineno) for f in traceback.extract_tb(err.__traceback__)][-4:])
        raise SystemExit(1)
