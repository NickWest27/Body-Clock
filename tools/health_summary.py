#!/usr/bin/env python3
"""Summarise an Apple Health export (export.xml) without sending it anywhere.

Run:  python3 health_summary.py path/to/export.xml
Prints counts and date ranges only, plus sleep segments outside 22:00-08:00,
so you can see whether naps and off-schedule sleeps were recorded.
Reads the file line by line, so a 1 GB+ export is fine.
"""
import re
import sys
from collections import Counter, defaultdict
from datetime import datetime

REC = re.compile(r'<Record\b([^>]*)>')
ATTR = re.compile(r'(\w+)="([^"]*)"')
DT = '%Y-%m-%d %H:%M:%S %z'


def parse_time(s):
    try:
        return datetime.strptime(s, DT)
    except (TypeError, ValueError):
        return None


def main(path):
    types = Counter()
    first = {}
    last = {}
    sleep_values = Counter()
    sleeps = []  # (start, end, value)
    with open(path, encoding='utf-8', errors='replace') as f:
        for line in f:
            for m in REC.finditer(line):
                a = dict(ATTR.findall(m.group(1)))
                t = a.get('type', '?').replace('HKQuantityTypeIdentifier', 'Q:').replace('HKCategoryTypeIdentifier', 'C:')
                types[t] += 1
                st = parse_time(a.get('startDate'))
                if st:
                    if t not in first or st < first[t]:
                        first[t] = st
                    if t not in last or st > last[t]:
                        last[t] = st
                if t == 'C:SleepAnalysis':
                    v = a.get('value', '').replace('HKCategoryValueSleepAnalysis', '')
                    sleep_values[v] += 1
                    en = parse_time(a.get('endDate'))
                    if st and en and en > st:
                        sleeps.append((st, en, v))

    print('RECORDS BY TYPE (count, first, last start date)')
    for t, n in types.most_common():
        print(f'  {t}: {n}  {first.get(t, "")!s:.10}  {last.get(t, "")!s:.10}')

    print('\nSLEEP VALUES')
    for v, n in sleep_values.most_common():
        print(f'  {v}: {n}')

    # Sleep segments by local date. Asleep stages only, counted once per overlap.
    asleep = [(s, e) for s, e, v in sleeps if v.startswith('Asleep')]
    asleep.sort()
    merged = []
    for s, e in asleep:
        if merged and s <= merged[-1][1]:
            merged[-1][1] = max(merged[-1][1], e)
        else:
            merged.append([s, e])

    daytime = []
    per_day = defaultdict(float)
    for s, e in merged:
        local_s = s
        per_day[local_s.date().isoformat()] += (e - s).total_seconds() / 3600
        # any part outside 22:00-08:00 local counts as off-schedule
        h = local_s.hour + local_s.minute / 60
        if 8 <= h < 22:
            daytime.append((s, e))

    print(f'\nASLEEP SEGMENTS: {len(merged)} (merged)')
    if merged:
        print(f'  first: {merged[0][0]}  last: {merged[-1][1]}')
    print('\nHOURS ASLEEP BY LOCAL DATE (last 30 dates)')
    for d in sorted(per_day)[-30:]:
        print(f'  {d}: {per_day[d]:.1f} h')

    print(f'\nDAYTIME ASLEEP SEGMENTS (start 08:00-22:00 local): {len(daytime)}')
    for s, e in daytime[-40:]:
        mins = int((e - s).total_seconds() // 60)
        print(f'  {s:%Y-%m-%d %H:%M} to {e:%H:%M}  {mins} min')


if __name__ == '__main__':
    if len(sys.argv) != 2:
        sys.exit(__doc__)
    main(sys.argv[1])
