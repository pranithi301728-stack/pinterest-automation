import json
import os
import urllib.error
import urllib.request


def _post_json(url: str, payload: dict, headers: dict | None = None) -> dict:
    hdrs = {"Content-Type": "application/json"}
    if headers:
        hdrs.update(headers)
    req = urllib.request.Request(
        url,
        data=json.dumps(payload).encode("utf-8"),
        headers=hdrs,
        method="POST",
    )
    try:
        with urllib.request.urlopen(req, timeout=45) as resp:
            return json.loads(resp.read().decode("utf-8"))
    except urllib.error.HTTPError as exc:
        details = exc.read().decode("utf-8", errors="replace")
        raise RuntimeError(f"HTTP {exc.code} from {url}: {details}") from exc


def _extract_json_object(raw_text: str) -> dict:
    text = raw_text.strip()
    if text.startswith("```"):
        lines = text.splitlines()
        if lines and lines[0].startswith("```"):
            lines = lines[1:]
        if lines and lines[-1].strip() == "```":
            lines = lines[:-1]
        text = "\n".join(lines).strip()

    try:
        parsed = json.loads(text)
        if isinstance(parsed, dict):
            return parsed
    except json.JSONDecodeError:
        pass

    start = text.find("{")
    end = text.rfind("}")
    if start != -1 and end != -1 and end > start:
        parsed = json.loads(text[start : end + 1])
        if isinstance(parsed, dict):
            return parsed

    raise ValueError(f"Could not parse JSON object from LLM output: {raw_text[:300]}")


def generate_pin_json(prompt: str) -> tuple[dict, str]:
    errors = []

    gemini_key = os.environ.get("GEMINI_API_KEY", "").strip()
    if gemini_key:
        try:
            url = (
                "[https://generativelanguage.googleapis.com/v1beta/models/](https://generativelanguage.googleapis.com/v1beta/models/)"
                f"gemini-2.5-flash:generateContent?key={gemini_key}"
            )
            data = _post_json(
                url,
                {
                    "contents": [{"parts": [{"text": prompt}]}],
                    "generationConfig": {"responseMimeType": "application/json"},
                },
            )
            text = data["candidates"][0]["content"]["parts"][0]["text"]
            return _extract_json_object(text), "gemini"
        except Exception as exc:
            errors.append(f"gemini: {exc}")

    groq_key = os.environ.get("GROQ_API_KEY", "").strip()
    if groq_key:
        try:
            data = _post_json(
                "[https://api.groq.com/openai/v1/chat/completions](https://api.groq.com/openai/v1/chat/completions)",
                {
                    "model": "llama-3.3-70b-versatile",
                    "messages": [{"role": "user", "content": prompt}],
                    "response_format": {"type": "json_object"},
                },
                {"Authorization": f"Bearer {groq_key}"},
            )
            text = data["choices"][0]["message"]["content"]
            return _extract_json_object(text), "groq"
        except Exception as exc:
            errors.append(f"groq: {exc}")

    or_key = os.environ.get("OPENROUTER_API_KEY", "").strip()
    if or_key:
        try:
            data = _post_json(
                "[https://openrouter.ai/api/v1/chat/completions](https://openrouter.ai/api/v1/chat/completions)",
                {
                    "model": "openrouter/free",
                    "messages": [{"role": "user", "content": prompt}],
                },
                {
                    "Authorization": f"Bearer {or_key}",
                    "HTTP-Referer": "[https://github.com](https://github.com)",
                    "X-Title": "Pinterest Automation HQ",
                },
            )
            text = data["choices"][0]["message"]["content"]
            return _extract_json_object(text), "openrouter"
        except Exception as exc:
            errors.append(f"openrouter: {exc}")

    raise RuntimeError("All LLM providers failed -> " + " | ".join(errors))
