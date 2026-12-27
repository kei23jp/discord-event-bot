"""Single-use invitations to the event reception. Never store or log invite codes."""
from time import time
import discord
from discord.http import Route

from model import require, accepting, Notice

def validate_card(ws, interaction, event):
    require(interaction.channel_id == ws.base["manage"] and
            getattr(interaction.message, "id", None) == event["resources"]["dashboard"],
            "イベント管理の対象カードから発行してください。")


def invite_data(user_id=None, *, lifetime=3600):
    data = dict(max_age=lifetime, max_uses=1, temporary=False, unique=True)
    if user_id:
        data["target_user_ids"] = [str(user_id)]
    return data


def lifetime_for(event, now):
    require(accepting(event, now) and not event.get("archiving"), "受付中のイベントに限り発行できます。")
    lifetime = min(3600, int(event["deadline"] - now)) if event["deadline"] else 3600
    require(lifetime >= 1, "申請期限が近いため発行できません。")
    return lifetime


async def issue(client, lobby, bot, event, user_id=None, *, probe=False):
    require(lobby.permissions_for(bot).create_instant_invite,
            "受付チャンネルでBotに「招待を作成」を許可してください。")
    age = lifetime_for(event, time())
    if probe:
        age = min(age, 60)
    payload = invite_data(user_id, lifetime=age)
    # discord.py 2.7's create_invite wrapper does not expose target_user_ids.
    # Use its authenticated, rate-limited HTTP transport for Discord's documented route.
    route = Route("POST", "/channels/{channel_id}/invites", channel_id=lobby.id)
    try:
        reason = "イベント受付への1回限りの招待"
        result = await client.http.request(route, json=payload, reason=reason)
    except discord.Forbidden:
        raise Notice("招待を作成できません。ようこその招待作成権限を確認してください。")
    try:
        require(result.get("max_uses") == payload["max_uses"] and result.get("max_age") == age and
                int(result["channel"]["id"]) == lobby.id and not result.get("temporary"),
                "招待の利用回数・有効期限・発行先が指定と異なります。")
        for field in ("role_ids", "target_user_ids"):
            if field in result:
                require(sorted(map(str, result[field] or [])) == sorted(payload.get(field, [])),
                        "招待のロールまたは対象者が指定と異なります。")
    except Exception:
        await client.delete_invite(result["code"], reason="検証不一致の招待を無効化")
        raise
    if probe:
        await client.delete_invite(result["code"], reason="検証用招待を発行直後に無効化")
        return {"role_echo": "role_ids" in result}
    return result


async def event_invite(client, interaction, event):
    ws = client.workspace
    validate_card(ws, interaction, event)
    now = time()
    lifetime_for(event, now)
    require(not ws.store.full(event), "定員に達しているため発行できません。")
    require(now - client.last_invite >= 10, "連続発行を防ぐため、10秒ほどお待ちください。")
    lobby = ws.home("lobby")
    require(lobby.permissions_for(interaction.user).create_instant_invite,
            "受付で「招待を作成」権限を持つ管理者だけが発行できます。")
    client.last_invite = now
    result = await issue(client.client, lobby, ws.guild.me, event)
    expires = discord.utils.parse_time(result.get("expires_at"))
    end = int(expires.timestamp()) if expires else int(now + result["max_age"])
    return (f'**{discord.utils.escape_markdown(event["name"])}｜受付への招待**\n'
            f'<https://discord.gg/{result["code"]}>\n'
            f'1回限り・<t:{end}:f> まで（<t:{end}:R>）。招待する方にだけ共有してください。\n'
            '入室後に「参加申請」を押し、管理者の承認をお待ちください。\n'
            'リンクはサーバーへの招待です。手動で受付を閉じた際は、必要に応じてサーバー設定で招待を取り消してください。')
