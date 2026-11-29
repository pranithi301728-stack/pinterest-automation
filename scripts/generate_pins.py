import datetime
from llm_client import generate_pin_json
from sheets_client import SheetsClient


def build_prompt(topic: str, keyword: str, board_id: str) -> str:
    return (
        "You are a Pinterest copywriter creating high-click pins for a spreadsheet template funnel.\n"
        f"Topic: {topic}\n"
        f"Keyword: {keyword}\n"
        f"Board_ID: {board_id}\n\n"
        "Return ONLY valid JSON with these exact keys:\n"
        '{"pin_title": "...", "hook": "...", "description": "..."}\n'
        "Rules:\n"
        "- pin_title: catchy, clear, under 90 characters\n"
        "- hook: short visual text overlay for the pin image, under 8 words\n"
        "- description: helpful 2-3 sentence Pinterest description naturally using the keyword, under 350 characters"
    )


def main() -> None:
    sheets = SheetsClient()

    keyword_rows = sheets.get_values("Keywords!A2:C")
    existing_queue = sheets.get_values("Queue!A2:G")

    queued_keywords = {
        row[2].strip().lower()
        for row in existing_queue
        if len(row) >= 3 and row[2].strip()
    }

    now_str = datetime.datetime.now(datetime.timezone.utc).strftime("%Y-%m-%d %H:%M:%S UTC")
    new_queue_rows: list[list[str]] = []

    for row in keyword_rows:
        topic = row[0].strip() if len(row) > 0 else ""
        keyword = row[1].strip() if len(row) > 1 else ""
        board_id = row[2].strip() if len(row) > 2 else "TBD"

        if not keyword:
            continue
        if keyword.lower() in queued_keywords:
            print(f"Skipping already queued keyword: {keyword}")
            continue

        prompt = build_prompt(topic or keyword, keyword, board_id)
        copy_data, provider = generate_pin_json(prompt)

        new_queue_rows.append([
            now_str,
            topic,
            keyword,
            board_id or "TBD",
            str(copy_data.get("pin_title", "")).strip(),
            str(copy_data.get("hook", "")).strip(),
            str(copy_data.get("description", "")).strip(),
        ])
        queued_keywords.add(keyword.lower())
        print(f"Generated pin copy for '{keyword}' via {provider}")

    if new_queue_rows:
        sheets.append_values("Queue!A:G", new_queue_rows)
        print(f"Appended {len(new_queue_rows)} row(s) to Queue!A:G")
    else:
        print("No new keywords to generate.")


if __name__ == "__main__":
    main()
