#!/usr/bin/env python3
"""Deterministic credential candidate generator for credential-spray.

Expands target keywords (harvested from scope/origin + page + source + banner)
into password candidates ordered by hit-likelihood, deduped. Keyword-derived
only; generic weak passwords live in enterprise-weak-passwords.txt / SecLists.

Run with -I (untrusted-cwd safe). Self-check: gen_candidates.py --selftest
"""
import argparse
import datetime
import sys


def case_variants(keyword):
    """original, Capitalized, lower, UPPER — first-seen order, deduped."""
    kw = keyword.strip()
    ordered = [kw, kw[:1].upper() + kw[1:], kw.lower(), kw.upper()]
    seen, out = set(), []
    for v in ordered:
        if v and v not in seen:
            seen.add(v)
            out.append(v)
    return out


# Suffixes applied after the year block, ordered by observed hit-rate.
TAIL_SUFFIXES = ["@123", "@123456", "123", "123456", "@1234", "!"]


def generate(keywords, year_min, year_max):
    years = list(range(year_max, year_min - 1, -1))  # recent first
    out, seen = [], set()

    def push(value):
        if value and value not in seen:
            seen.add(value)
            out.append(value)

    for keyword in keywords:
        for kw in case_variants(keyword):
            for y in years:
                push(f"{kw}@{y}")
            for y in years:
                push(f"{kw}{y}")
            for sep in ("_", "#"):
                for y in years:
                    push(f"{kw}{sep}{y}")
            for suffix in TAIL_SUFFIXES:
                push(f"{kw}{suffix}")
            for y in years:
                push(f"{kw}@{y}!")
    # Pairwise cross-combination of distinct environmental keywords (capped for compactness)
    base_words = [k.strip() for k in keywords if k.strip()][:8]
    if len(base_words) >= 2:
        for i, left in enumerate(base_words):
            for j, right in enumerate(base_words):
                if i == j:
                    continue
                for sep in ("@", "_", "#", ""):
                    push(f"{left}{sep}{right}")
                    push(f"{left[:1].upper() + left[1:]}{sep}{right}")
    return out


def selftest():
    cands = generate(["weaver"], 2020, 2027)
    assert "Weaver@2023" in cands, "capitalized year form missing"
    assert "weaver@2023" in cands, "lowercase year form missing"
    assert "Weaver2023" in cands, "no-separator year form missing"
    assert "Weaver_2023" in cands, "underscore year form missing"
    assert "Weaver#2023" in cands, "hash year form missing"
    assert "Weaver@2023!" in cands, "bang year form missing across full window"
    assert len(cands) == len(set(cands)), "candidates must be deduped"
    assert cands.index("Weaver@2023") < cands.index("Weaver123456"), "year block must precede plain suffixes"
    combo = generate(["weaver", "ops"], 2020, 2024)
    assert "Weaver@ops" in combo and "weaver_ops" in combo, "pairwise keyword combo missing"
    assert generate(["a", "b"], 2020, 2024) == generate(["a", "b"], 2020, 2024), "must be deterministic"
    assert generate(["  "], 2020, 2023) == [], "blank keyword must produce nothing"
    print("selftest ok:", len(cands), "candidates for ['weaver'] 2020-2027")


def main():
    next_year = datetime.date.today().year + 1
    ap = argparse.ArgumentParser(description="Generate keyword-derived candidates.")
    ap.add_argument("--keyword", action="append", default=[], help="target keyword (repeatable)")
    ap.add_argument("--year-min", type=int, default=2020)
    ap.add_argument("--year-max", type=int, default=next_year)
    ap.add_argument("--out", help="write to file instead of stdout")
    ap.add_argument("--selftest", action="store_true")
    args = ap.parse_args()

    if args.selftest:
        selftest()
        return
    if not args.keyword:
        ap.error("at least one --keyword is required (or use --selftest)")
    if args.year_max < args.year_min:
        ap.error("--year-max must be >= --year-min")

    lines = generate(args.keyword, args.year_min, args.year_max)
    text = "\n".join(lines) + ("\n" if lines else "")
    if args.out:
        with open(args.out, "w", encoding="utf-8") as fh:
            fh.write(text)
        print(f"wrote {len(lines)} candidates -> {args.out}", file=sys.stderr)
    else:
        sys.stdout.write(text)


if __name__ == "__main__":
    main()
