#!/usr/bin/env python3
"""Builds the page's state table from the checked research rows.

Reads   state_premium_tax_rows_v4.json   (50 rows; every row re-opened at its address on 12 November 2026)
        state_wc_fund_rows_v4.json       (4 rows)
Writes  state_data.js                    two small tables the page embeds: STAX and WCFUND (and WCPEND)

Rules:
  1. A state shows its premium tax plus a 2% allowance for boards, bureaus and workers' compensation assessments.
     The allowance is the page's, not this table's; this table carries only what was read.
  2. An add-on is carried only where it was read in an official source and reaches all three lines
     (Georgia's local premium tax, Kentucky's surcharge, West Virginia's additional premium tax).
  3. A state with no rate (Oregon: its general section is repealed) carries r = null, never 0. Arkansas, not read, is absent.
  4. One general rate a state; where the lines differ, a short note says so.
  5. Workers' compensation leaves the captive in North Dakota, Ohio and Washington. Wyoming is pending and only flagged.
"""
import json, os, sys
HERE = os.path.dirname(os.path.abspath(__file__))
rows = json.load(open(os.path.join(HERE, "state_premium_tax_rows_v4.json"), encoding="utf-8"))
wc = json.load(open(os.path.join(HERE, "state_wc_fund_rows_v4.json"), encoding="utf-8"))

SHORT = {  # how the page names each source: the section, or the regulator's document where the statute was not reached
 "AL":"Ala. Code § 27-4A-3","AK":"AS 21.09.210","AZ":"A.R.S. § 20-224","CA":"Cal. Rev. & Tax. Code § 12202",
 "CO":"C.R.S. 10-3-209, as amended in 2025","CT":"Conn. Gen. Stat. §§ 12-202 and 12-210","DC":"D.C. Code § 47-2608",
 "DE":"18 Del. C. § 702","FL":"Fla. Stat. § 624.509","GA":"Georgia Commissioner of Insurance, Premium Tax FAQs",
 "HI":"HRS § 431:7-202","IA":"Iowa Code § 432.1","ID":"Idaho Code § 41-402","IL":"215 ILCS 5/409",
 "IN":"Indiana Department of Insurance, fee schedule (IC 27-1-18-2)","KS":"K.S.A. 40-252","KY":"KRS 136.340",
 "LA":"La. R.S. 22:831","MA":"Mass. Gen. Laws ch. 63, § 22","MD":"Md. Code, Insurance § 6-103","ME":"36 M.R.S. § 2513",
 "MI":"MCL 206.635","MN":"Minn. Stat. § 297I.05","MO":"RSMo § 148.340","MS":"Mississippi Department of Revenue",
 "MT":"MCA 33-2-705","NC":"N.C. Gen. Stat. § 105-228.5","ND":"N.D.C.C. § 26.1-03-17","NE":"Neb. Rev. Stat. § 77-908",
 "NH":"RSA 400-A:32","NJ":"New Jersey Division of Taxation, Form EM","NM":"NMSA 1978, § 7-40-3","NV":"NRS 680B.027",
 "NY":"N.Y. Tax Law § 1502-a","OH":"R.C. 5729.03","OK":"36 O.S. § 624","OR":"ORS 731.816, repealed",
 "PA":"Tax Reform Code of 1971, § 902","RI":"R.I. Gen. Laws § 44-17-1","SC":"S.C. Code § 38-7-20","SD":"SDCL 10-44-2",
 "TN":"Tenn. Code Ann. § 56-4-205, as quoted by the Department","TX":"Tex. Ins. Code § 221.002","UT":"Utah Code § 59-9-101",
 "VA":"Va. Code § 58.1-2501","VT":"32 V.S.A. § 8551","WA":"RCW 48.14.020","WI":"Wis. Stat. § 76.63",
 "WV":"W. Va. Code §§ 33-3-14 and 33-3-14a","WY":"W.S. 26-4-103"}
ADD = {"GA":"a 2.5% local premium tax","KY":"a 1.8% surcharge collected from policyholders","WV":"a 1% additional premium tax"}
NOTE = {  # rule 4: differences between the lines, and rates that change by year, in one short sentence each
 "NC":"Workers’ compensation is taxed at 2.5% here, and property carries an extra 0.74%.",
 "SC":"Workers’ compensation is taxed separately here.","VA":"Workers’ compensation is taxed separately here.",
 "TN":"Workers’ compensation is taxed separately here.","WI":"Fire insurance is taxed at 2.375% here.",
 "AL":"Some rural property is taxed at 1% here.","MS":"Fire premiums carry an extra 1% here.",
 "IA":"The rate steps down to 0.9% from 2027.","KS":"The rate was 2% for 2025.",
 "LA":"The statute sets $300 for each $10,000 of premium.","CO":"The 2% applies from 1 January 2026."}

def kind(grade):
    g = grade.lower()
    if g.startswith("derived"): return "derived from the statute"
    if "regulator" in g: return "regulator"
    if "session law" in g or "enrolled" in g: return "session law"
    return "statute"

stax = {}
for r in sorted(rows, key=lambda x: x["code"]):
    c = r["code"]
    assert c in SHORT, c
    assert r.get("checked", "").startswith("confirmed"), (c, r.get("checked"))
    e = {"r": r["rate_pct"], "sec": SHORT[c], "u": r["url"], "g": kind(r["grade"])}
    if r.get("addon_pct"):
        assert c in ADD, c
        e["a"] = r["addon_pct"]; e["at"] = ADD[c]
    if c in NOTE: e["n"] = NOTE[c]
    if r["rate_pct"] is None: assert c == "OR"
    stax[c] = e
assert len(stax) == 50 and "AR" not in stax
assert all(v["r"] is None or 0.4 < v["r"] < 5 for v in stax.values())

fund, pend = {}, {}
for r in wc:
    s = r["sources"][0]
    if r["code"] == "WY": pend["WY"] = {"u": s["url"]}
    else: fund[r["code"]] = {"sec": {"ND":"the State of North Dakota","OH":"R.C. 4123.35","WA":"RCW 51.14.010"}[r["code"]], "u": s["url"], "self": 1 if r["self_insurance"].startswith("yes") else 0}
assert sorted(fund) == ["ND", "OH", "WA"]

out = ("  /* built by build_state_data.py from the checked research rows (State_Research_Register_v4.md, 12 November 2026) */\n"
       "  var STAX=" + json.dumps(stax, ensure_ascii=False, separators=(",", ":")) + ";\n"
       "  var WCFUND=" + json.dumps(fund, ensure_ascii=False, separators=(",", ":")) + ",WCPEND=" + json.dumps(pend, ensure_ascii=False, separators=(",", ":")) + ";\n")
open(os.path.join(HERE, "state_data.js"), "w", encoding="utf-8").write(out)
print("STAX %d rows, WCFUND %d, WCPEND %d, %d bytes" % (len(stax), len(fund), len(pend), len(out.encode("utf-8"))))
