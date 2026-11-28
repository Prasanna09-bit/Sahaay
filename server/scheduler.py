from server.db import append_receipt, connect, deadline, enqueue, stamp


def advance():
    now = stamp()
    with connect(write=True) as con:
        due = con.execute(
            """SELECT id, level, created_at FROM alerts
               WHERE due_at<=? AND state IN ('SENT','PUSHED','SEEN','ESCALATED')
               ORDER BY due_at, id""",
            (now,),
        ).fetchall()
        for alert in due:
            level = alert["level"] + 1
            while True:
                if level == 4:
                    state, next_due = "UNREACHABLE", None
                else:
                    state = "ESCALATED"
                    next_due = deadline(alert["created_at"], 20 * level)
                    enqueue(con, alert["id"], level)
                con.execute(
                    "UPDATE alerts SET state=?, level=?, due_at=? WHERE id=?",
                    (state, level, next_due, alert["id"]),
                )
                append_receipt(con, alert["id"], state, "scheduler")
                if next_due is None or next_due > now:
                    break
                level += 1
