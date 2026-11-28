import os
import sqlite3
from pathlib import Path

from fastapi import FastAPI

app = FastAPI()
data = Path(os.getenv("SAHAAY_DATA", "/data"))


@app.get("/health")
def health():
    data.mkdir(parents=True, exist_ok=True)
    with sqlite3.connect(data / "sahaay.db") as con:
        con.execute("SELECT 1")
    return {"ok": True, "push": False, "db": True}
