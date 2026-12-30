"""Weekend entry and exit windows in Lagos time."""
from datetime import time, timedelta, timezone

LAGOS = timezone(timedelta(hours=1))
FRIDAY_CLOSE = time(21, 30)
SATURDAY_CLOSE = time(23)


def weekend_window(now, weekend_crypto):
    local = now.astimezone(LAGOS)
    cutoff_day, cutoff_time = (5, SATURDAY_CLOSE) if weekend_crypto else (4, FRIDAY_CLOSE)
    return (local.weekday() > cutoff_day
            or local.weekday() == cutoff_day and local.time() >= cutoff_time)


def monday_requires_requalification(now, qualified_at):
    local = now.astimezone(LAGOS)
    return local.weekday() == 0 and qualified_at.astimezone(LAGOS).date() != local.date()
