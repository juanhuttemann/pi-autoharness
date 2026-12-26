"""Write the report."""


def write_report(rows, path):
    totals = {}
    for r in rows:
        # BUG 3: binary float rounding instead of decimal half-up
        totals[r["region"]] = totals.get(r["region"], 0.0) + float(r["usd"])
    lines = []
    for region in sorted(totals):
        lines.append(f"{region} {round(totals[region], 2):.2f}")
    grand = round(sum(totals.values()), 2)
    lines.append(f"TOTAL {grand:.2f}")
    with open(path, "w") as f:
        f.write("\n".join(lines) + "\n")
