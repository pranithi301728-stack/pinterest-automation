import json
import os
import urllib.error
import urllib.parse
import urllib.request


class SheetsClient:
    def __init__(self, spreadsheet_id: str | None = None):
        self.spreadsheet_id = (spreadsheet_id or os.environ["SHEET_ID"]).strip()
        self._access_token: str | None = None

    def _request_json(
        self,
        url: str,
        method: str = "GET",
        payload: dict | None = None,
        form_data: dict | None = None,
        headers: dict | None = None,
    ) -> dict:
        hdrs = dict(headers) if headers else {}
        data = None

        if form_data is not None:
            data = urllib.parse.urlencode(form_data).encode("utf-8")
            hdrs["Content-Type"] = "application/x-www-form-urlencoded"
        elif payload is not None:
            data = json.dumps(payload).encode("utf-8")
            hdrs["Content-Type"] = "application/json"

        req = urllib.request.Request(url, data=data, headers=hdrs, method=method)
        try:
            with urllib.request.urlopen(req, timeout=30) as resp:
                body = resp.read().decode("utf-8")
                return json.loads(body) if body else {}
        except urllib.error.HTTPError as exc:
            details = exc.read().decode("utf-8", errors="replace")
            raise RuntimeError(f"HTTP {exc.code} from {url}: {details}") from exc

    def get_access_token(self) -> str:
        if self._access_token:
            return self._access_token

        data = self._request_json(
            "https://oauth2.googleapis.com/token",
            method="POST",
            form_data={
                "client_id": os.environ["GOOGLE_CLIENT_ID"].strip(),
                "client_secret": os.environ["GOOGLE_CLIENT_SECRET"].strip(),
                "refresh_token": os.environ["GOOGLE_REFRESH_TOKEN"].strip(),
                "grant_type": "refresh_token",
            },
        )
        token = data.get("access_token")
        if not token:
            raise RuntimeError(f"Token response missing access_token: {data}")
        self._access_token = token
        return token

    def get_values(self, range_name: str) -> list[list[str]]:
        token = self.get_access_token()
        encoded_range = urllib.parse.quote(range_name)
        url = (
            f"https://sheets.googleapis.com/v4/spreadsheets/{self.spreadsheet_id}"
            f"/values/{encoded_range}"
        )
        res = self._request_json(
            url,
            method="GET",
            headers={"Authorization": f"Bearer {token}"},
        )
        return res.get("values", [])

    def append_values(
        self,
        range_name: str,
        rows: list[list[str]],
        value_input_option: str = "USER_ENTERED",
    ) -> dict:
        if not rows:
            return {}
        token = self.get_access_token()
        encoded_range = urllib.parse.quote(range_name)
        query = urllib.parse.urlencode({"valueInputOption": value_input_option})
        url = (
            f"https://sheets.googleapis.com/v4/spreadsheets/{self.spreadsheet_id}"
            f"/values/{encoded_range}:append?{query}"
        )
        return self._request_json(
            url,
            method="POST",
            payload={"values": rows},
            headers={"Authorization": f"Bearer {token}"},
        )
