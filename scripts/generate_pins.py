import datetime
import os
import re
import uuid

from llm_client import generate_pin_json
from sheets_client import SheetsClient


DEFAULT_TOPICS = [
    "1099 Tax Tracker",
    "Freelance Income Log",
    "Quarterly Tax Estimator",
    "Mileage Deduction Log",
    "Side Hustle Budget",
]


def _slug_id(prefix: str = "PIN") -> str:
    return f"{prefix}-{uuid.uuid4().hex[:8].upper()}"


def _clean_text(value: object, fallback: str = "") -> str:
    if value is None:
        return fallback
    text = str(value).strip()
    text = re.sub(r"\[([^\]]+)\]\(([^)]+)\)", r"\1", text)
    return text or fallback


def _get_topics() -> list[str]:
    raw = os.environ.get("PIN_TOPICS", "").strip()
    if not raw:
        return DEFAULT_TOPICS
    topics = [item.strip() for item in raw.split(",") if item.strip()]
    return topics or DEFAULT_TOPICS


def _build_prompt(topic: str) -> str:
    return (
        "You are a Pinterest copywriter for spreadsheet and personal finance templates.\n"
        f"Create one Pinterest pin draft for the topic: '{topic}'.\n"
        "Return ONLY a valid JSON object with these exact keys:\n"
        "{\n"
        '  "title": "Catchy, keyword-rich Pinterest title under 100 chars",\n'
        '  "hook": "Short visual overlay hook under 8 words",\n'
        '  "description": "Helpful Pinterest description (180-320 chars) with natural keywords and a soft call to action",\n'
        '  "board_id": "Target Pinterest board name or ID",\n'
        '  "image_url": "",\n'
        '  "destination_url": ""\n'
        "}\n"
        "Do not wrap the response in Markdown code fences."
    )


def main() -> None:
    spreadsheet_id = (
        os.environ.get("SHEET_ID", "").strip()
        or os.environ.get("SPREADSHEET_ID", "").strip()
        or None
    )
    client = SheetsClient(spreadsheet_id=spreadsheet_id)
    sheet_tab = os.environ.get("QUEUE_TAB", "Queue").strip() or "Queue"
    range_name = f"{sheet_tab}!A:J"

    topics = _get_topics()
    default_board_id = os.environ.get("PINTEREST_BOARD_ID", "Spreadsheet Templates").strip()
    default_dest_url = os.environ.get("DESTINATION_URL", "").strip()
    default_image_url = os.environ.get("IMAGE_URL", "").strip()

    rows_to_append: list[list[str]] = []

    for topic in topics:
        prompt = _build_prompt(topic)
        copy_data, provider = generate_pin_json(prompt)

        now_utc = datetime.datetime.now(datetime.timezone.utc).strftime("%Y-%m-%d %H:%M:%S UTC")
        pin_id = _slug_id("PIN")
        status = "Draft"
        board_id = _clean_text(copy_data.get("board_id"), default_board_id)
        title = _clean_text(copy_data.get("title"), f"{topic} Template")
        hook = _clean_text(copy_data.get("hook"), topic)
        description_body = _clean_text(copy_data.get("description"), "")
        description = (
            f"{hook} — {description_body}".strip(" —")
            if hook and description_body
            else (description_body or hook)
        )
        image_url = _clean_text(copy_data.get("image_url"), default_image_url)
        destination_url = _clean_text(copy_data.get("destination_url"), default_dest_url)
        created_at = now_utc
        posted_timestamp = ""

        # Exact column order A..J:
        # A: Pin_ID | B: Status | C: Board_ID | D: Title | E: Description
        # F: Image_URL | G: Destination_URL | H: Topic | I: Created_At | J: Posted_Timestamp
        rows_to_append.append(
            [
                pin_id,
                status,
                board_id,
                title,
                description,
                image_url,
                destination_url,
                topic,
                created_at,
                posted_timestamp,
            ]
        )
        print(f"Prepared {pin_id} for '{topic}' via {provider}")

    if rows_to_append:
        client.append_values(range_name, rows_to_append)
        print(f"Appended {len(rows_to_append)} rows to {range_name}")


if __name__ == "__main__":
    main()
