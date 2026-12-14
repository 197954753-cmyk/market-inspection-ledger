#!/usr/bin/env python3
import argparse
import base64
import hashlib
import json
import os
import re
from collections import Counter
from datetime import date, datetime, timedelta
from pathlib import Path

import openpyxl
from cryptography.hazmat.primitives import hashes
from cryptography.hazmat.primitives.ciphers.aead import AESGCM
from cryptography.hazmat.primitives.kdf.pbkdf2 import PBKDF2HMAC


COMPANY_BY_SHEET = {
    "省内": "省内销售公司",
    "西安": "西安销售公司",
    "青海": "青海销售公司",
    "北方公司": "北方公司",
    "银川": "银川销售公司",
}

PERSON_COLUMNS = [
    ("dealer", "经销商", 6, 7, 8, 9),
    ("salesperson", "业务员", 10, 11, 12, 13),
    ("management", "管理人员", 14, 15, 16, 17),
    ("executive", "高管", 18, 19, 20, 21),
    ("other", "其他", 22, 23, None, None),
]

ROLE_KEYWORDS = [
    "大区副经理",
    "大区经理",
    "区域经理",
    "省区经理",
    "业务经理",
    "城市经理",
    "副经理",
    "总监",
    "主管",
    "业务员",
    "负责人",
    "经理",
]

PROPAGATE_MERGED_COLUMNS = {7, 8, 9, 11, 12, 13, 15, 16, 17, 19, 20, 21, 23}


def clean(value):
    if value is None:
        return ""
    if isinstance(value, datetime):
        return value.isoformat()
    if isinstance(value, date):
        return value.isoformat()
    return re.sub(r"\s+", " ", str(value)).strip()


def compact_name(value):
    return (
        clean(value)
        .replace("（兼）", "")
        .replace("(兼)", "")
        .replace(" ", "")
        .strip()
    )


def parse_date(value, default_year=2026):
    if isinstance(value, datetime):
        return value.date().isoformat()
    if isinstance(value, date):
        return value.isoformat()
    text = clean(value)
    if not text:
        return None
    match = re.search(r"(20\d{2})[./年-](\d{1,2})[./月-](\d{1,2})", text)
    if match:
        year, month, day = map(int, match.groups())
    else:
        match = re.search(r"(\d{1,2})[./月-](\d{1,2})", text)
        if not match:
            return None
        month, day = map(int, match.groups())
        year = default_year
    try:
        return date(year, month, day).isoformat()
    except ValueError:
        return None


def parse_amount(value):
    if value is None or value == "":
        return 0.0
    if isinstance(value, (int, float)):
        return float(value)
    text = clean(value)
    if text in {"/", "-", "—", "无"}:
        return 0.0
    match = re.search(r"-?\d+(?:,\d{3})*(?:\.\d+)?", text)
    return float(match.group(0).replace(",", "")) if match else 0.0


def parse_result_fine(name, result, fallback):
    amount = parse_amount(fallback)
    if amount:
        return amount
    text = clean(result)
    if not text:
        return 0.0
    compact_text = re.sub(r"\s+", "", text)
    positions = [
        match.start()
        for match in re.finditer(r"(?:罚款|处罚款|经济处罚)", compact_text)
    ]
    compact = compact_name(name)
    name_position = compact_text.find(compact)
    if positions and name_position >= 0:
        nearest = min(positions, key=lambda position: abs(position - name_position))
        window = compact_text[nearest : nearest + 80]
        match = re.search(r"(\d+(?:,\d{3})*(?:\.\d+)?)\s*元", window)
        if match:
            return float(match.group(1).replace(",", ""))
    all_amounts = re.findall(
        r"(?:罚款|处罚款|经济处罚)[^。；\n]{0,30}?(\d+(?:,\d{3})*(?:\.\d+)?)\s*元",
        text,
    )
    if len(all_amounts) == 1:
        return float(all_amounts[0].replace(",", ""))
    equal_match = re.search(r"各\s*(\d+(?:\.\d+)?)\s*(?:元)?", text)
    if equal_match:
        return float(equal_match.group(1))
    return 0.0


def split_names(value):
    text = clean(value)
    if not text or text in {"/", "-", "—"}:
        return []
    parts = [part.strip() for part in re.split(r"[、，,]", text) if part.strip()]
    return parts or [text]


def infer_name_from_result(result):
    text = compact_name(result)
    candidates = []
    patterns = [
        r"([\u4e00-\u9fa5]{2,4})(?:予以|给予)(?:辞退|书面警告|通报批评|降职|降级|降薪|警告)",
        r"对([\u4e00-\u9fa5]{2,4})给予(?:辞退|书面警告|通报批评|降职|降级|降薪|警告)",
    ]
    for pattern in patterns:
        candidates.extend(re.findall(pattern, text))
    ignored = {
        "公司",
        "员工",
        "人员",
        "本人",
        "亲属",
        "相关",
        "下级",
        "管理",
        "业务员",
        "经销商",
        "负责人",
    }
    unique = list(dict.fromkeys(name for name in candidates if name not in ignored))
    return unique[0] if len(unique) == 1 else ""


def classify_sanction(result):
    text = clean(result)
    if not text or text in {"/", "-", "—"}:
        return 0, "无纪律处分"
    if re.search(r"辞退|解除.{0,4}(劳动关系|劳动合同)", text):
        return 4, "辞退"
    if re.search(r"降职|降级|降薪", text):
        return 3, "降职（级）、降薪"
    if "书面警告" in text:
        return 2, "书面警告"
    if "通报批评" in text or "警示通报" in text:
        return 1, "通报批评"
    return -1, "其他/需人工确认"


def detect_role_detail(name, context):
    target = compact_name(name)
    compact_context = re.sub(r"\s+", "", clean(context))
    position = compact_context.find(target)
    if position < 0:
        return ""
    window = compact_context[max(0, position - 30) : position + len(target) + 30]
    for role in ROLE_KEYWORDS:
        if role in window:
            return role
    return ""


def person_id(name):
    digest = hashlib.sha1(compact_name(name).encode("utf-8")).hexdigest()[:12]
    return f"p-{digest}"


def case_id(sheet, doc_no, seq, fallback_row):
    basis = doc_no or f"{sheet}-{seq or fallback_row}"
    digest = hashlib.sha1(basis.encode("utf-8")).hexdigest()[:12]
    return f"c-{digest}"


def add_persons(case, row, combined_context, source_year):
    row_results = []
    for category, label, name_col, result_col, fine_col, compensation_col in PERSON_COLUMNS:
        raw_name = row[name_col - 1]
        raw_result = row[result_col - 1] if result_col else ""
        names = split_names(raw_name)
        inferred_name = ""
        if not names:
            inferred_name = infer_name_from_result(raw_result)
            if not inferred_name:
                continue
            names = [inferred_name]
        if clean(raw_result) and clean(raw_result) not in {"/", "-", "—"}:
            row_results.append(clean(raw_result))
            if clean(raw_result) not in case["decisionParts"]:
                case["decisionParts"].append(clean(raw_result))
        raw_fine = row[fine_col - 1] if fine_col else ""
        raw_comp = row[compensation_col - 1] if compensation_col else ""
        compensation = parse_amount(raw_comp)
        for name in names:
            compact = compact_name(name)
            if not compact:
                continue
            fine = parse_result_fine(name, raw_result, raw_fine)
            level, sanction_label = classify_sanction(raw_result)
            role_detail = (
                ""
                if category == "dealer"
                else detect_role_detail(name, " ".join([combined_context, *row_results]))
            )
            case["persons"].append(
                {
                    "id": person_id(compact),
                    "name": clean(name),
                    "normalizedName": compact,
                    "roleCategory": category,
                    "roleLabel": label,
                    "roleDetail": role_detail,
                    "nameInferred": bool(inferred_name),
                    "isRegionalManager": bool(
                        category != "dealer"
                        and role_detail in {"大区经理", "大区副经理"}
                    ),
                    "result": clean(raw_result),
                    "sanctionLevel": level,
                    "sanctionLabel": sanction_label,
                    "fine": fine,
                    "compensation": compensation,
                    "sourceYear": source_year,
                }
            )
            if inferred_name:
                warning = (
                    f"{label}姓名列为“/”或为空，依据处理结果补全为“{inferred_name}”。"
                )
                if warning not in case["dataWarnings"]:
                    case["dataWarnings"].append(warning)


def parse_workbook(path):
    wb = openpyxl.load_workbook(path, data_only=True, read_only=False)
    workbook_year_match = re.search(r"(20\d{2})", Path(path).name)
    source_year = int(workbook_year_match.group(1)) if workbook_year_match else date.today().year
    cases = []

    for ws in wb.worksheets:
        company = COMPANY_BY_SHEET.get(ws.title, ws.title)
        current = None
        merged_values = {}
        for merged in ws.merged_cells.ranges:
            if (
                merged.min_col == merged.max_col
                and merged.min_col in PROPAGATE_MERGED_COLUMNS
            ):
                value = ws.cell(merged.min_row, merged.min_col).value
                for row_number in range(merged.min_row, merged.max_row + 1):
                    merged_values[(row_number, merged.min_col)] = value
        for row_number, row in enumerate(
            ws.iter_rows(min_row=6, max_col=24, values_only=True), start=6
        ):
            row = list(row)
            for column in PROPAGATE_MERGED_COLUMNS:
                if not clean(row[column - 1]) and (row_number, column) in merged_values:
                    row[column - 1] = merged_values[(row_number, column)]
            if not any(clean(value) for value in row):
                continue

            seq = clean(row[0])
            doc_name = clean(row[1])
            doc_no = clean(row[2])
            doc_date_raw = row[3]
            issue = clean(row[4])
            remark = clean(row[23]) if len(row) > 23 else ""
            has_document = any([doc_name, doc_no, clean(doc_date_raw), issue])

            if not has_document and current is not None:
                case = current
            else:
                case = {
                    "id": case_id(ws.title, doc_no, seq, row_number),
                    "sourceSheet": ws.title,
                    "company": company,
                    "sequence": seq,
                    "documentName": doc_name,
                    "documentNumber": doc_no,
                    "documentDate": parse_date(doc_date_raw, source_year),
                    "issue": issue,
                    "decisionParts": [],
                    "decision": "",
                    "dataWarnings": [],
                    "remark": remark,
                    "persons": [],
                }
                cases.append(case)
                current = case

            if remark and not case["remark"]:
                case["remark"] = remark
            combined_context = " ".join(filter(None, [case["issue"], case["remark"]]))
            add_persons(case, row, combined_context, source_year)

    for case in cases:
        case["decision"] = "\n".join(case.pop("decisionParts", []))
        case["fineTotal"] = round(sum(p["fine"] for p in case["persons"]), 2)
        case["compensationTotal"] = round(
            sum(p["compensation"] for p in case["persons"]), 2
        )
        case["personCount"] = len({p["id"] for p in case["persons"]})
        case["searchText"] = " ".join(
            filter(
                None,
                [
                    case["company"],
                    case["documentName"],
                    case["documentNumber"],
                    case["issue"],
                    case["decision"],
                    case["remark"],
                    *[p["name"] for p in case["persons"]],
                ],
            )
        )

    people = {}
    for case in cases:
        for person in case["persons"]:
            record = people.setdefault(
                person["id"],
                {
                    "id": person["id"],
                    "name": person["name"],
                    "normalizedName": person["normalizedName"],
                    "roleCategories": set(),
                    "roleLabels": set(),
                    "roleDetails": set(),
                    "isRegionalManager": False,
                    "caseIds": [],
                    "sanctionLevels": [],
                    "fine": 0.0,
                    "compensation": 0.0,
                },
            )
            record["roleCategories"].add(person["roleCategory"])
            record["roleLabels"].add(person["roleLabel"])
            if person["roleDetail"]:
                record["roleDetails"].add(person["roleDetail"])
            record["isRegionalManager"] |= person["isRegionalManager"]
            if case["id"] not in record["caseIds"]:
                record["caseIds"].append(case["id"])
            if person["sanctionLevel"] > 0:
                record["sanctionLevels"].append(person["sanctionLevel"])
            record["fine"] += person["fine"]
            record["compensation"] += person["compensation"]

    normalized_people = []
    for record in people.values():
        record["roleCategories"] = sorted(record["roleCategories"])
        record["roleLabels"] = sorted(record["roleLabels"])
        record["roleDetails"] = sorted(record["roleDetails"])
        record["fine"] = round(record["fine"], 2)
        record["compensation"] = round(record["compensation"], 2)
        record["highestSanctionLevel"] = max(record["sanctionLevels"], default=0)
        record["caseCount"] = len(record["caseIds"])
        normalized_people.append(record)
    normalized_people.sort(key=lambda item: (-item["caseCount"], item["name"]))

    policy = {
        "name": "金徽酒股份有限公司员工违规违纪管理办法（试行）",
        "documentNumber": "金徽酒股份〔2025〕102号",
        "effectiveDate": "2025-03-31",
        "levels": [
            {"level": 1, "label": "通报批评", "retentionMonths": 1},
            {"level": 2, "label": "书面警告", "retentionMonths": 3},
            {"level": 3, "label": "降职（级）、降薪", "retentionMonthsMin": 3, "retentionMonthsMax": 12},
            {"level": 4, "label": "辞退", "retentionMonths": None},
        ],
        "references": [
            "第四条：纪律处分包括通报批评、书面警告、降职（级）/降薪、辞退。",
            "第五条：处分保留期分别为1个月、3个月、3至12个月。",
            "第十四条：年度内3次通报批评升为书面警告；3次书面警告升为降职/降薪；降职/降薪后再受书面警告应辞退。",
            "第十五条：处分保留期内再犯，按原处分与本次拟定处分组合升级或延长保留期。",
            "第十六条、第十七条：存在减轻或从重情形时，仍需结合证据人工复核。",
        ],
    }

    return {
        "schemaVersion": 1,
        "generatedAt": datetime.now().astimezone().isoformat(),
        "sourceYear": source_year,
        "sourceFile": Path(path).name,
        "sourceSha256": hashlib.sha256(Path(path).read_bytes()).hexdigest(),
        "policy": policy,
        "companies": sorted(
            set(COMPANY_BY_SHEET.values()) | {case["company"] for case in cases}
        ),
        "cases": cases,
        "people": normalized_people,
        "stats": {
            "caseCount": len(cases),
            "personCount": len(normalized_people),
            "fineTotal": round(sum(case["fineTotal"] for case in cases), 2),
            "compensationTotal": round(
                sum(case["compensationTotal"] for case in cases), 2
            ),
            "byCompany": dict(Counter(case["company"] for case in cases)),
            "bySanction": dict(
                Counter(
                    person["sanctionLabel"]
                    for case in cases
                    for person in case["persons"]
                    if person["sanctionLevel"] > 0
                )
            ),
        },
    }


def encrypt_payload(payload, password, iterations):
    plaintext = json.dumps(
        payload, ensure_ascii=False, separators=(",", ":")
    ).encode("utf-8")
    salt = os.urandom(16)
    nonce = os.urandom(12)
    key = PBKDF2HMAC(
        algorithm=hashes.SHA256(),
        length=32,
        salt=salt,
        iterations=iterations,
    ).derive(password.encode("utf-8"))
    ciphertext = AESGCM(key).encrypt(nonce, plaintext, b"inspection-dashboard-v1")
    return {
        "v": 1,
        "kdf": "PBKDF2-SHA256",
        "iterations": iterations,
        "salt": base64.b64encode(salt).decode("ascii"),
        "iv": base64.b64encode(nonce).decode("ascii"),
        "ciphertext": base64.b64encode(ciphertext).decode("ascii"),
    }


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("workbook")
    parser.add_argument(
        "--output",
        default=Path(__file__).resolve().parents[1] / "public" / "data.enc",
    )
    parser.add_argument("--iterations", type=int, default=310000)
    parser.add_argument("--plain-output")
    args = parser.parse_args()

    password = os.environ.get("DASHBOARD_PASSWORD", "")
    if len(password) < 12:
        raise SystemExit("DASHBOARD_PASSWORD must contain at least 12 characters")

    payload = parse_workbook(args.workbook)
    output = Path(args.output)
    output.parent.mkdir(parents=True, exist_ok=True)
    output.write_text(
        json.dumps(
            encrypt_payload(payload, password, args.iterations),
            ensure_ascii=False,
            separators=(",", ":"),
        ),
        encoding="utf-8",
    )
    if args.plain_output:
        Path(args.plain_output).write_text(
            json.dumps(payload, ensure_ascii=False, indent=2), encoding="utf-8"
        )
    print(
        json.dumps(
            {
                "output": str(output),
                "caseCount": payload["stats"]["caseCount"],
                "personCount": payload["stats"]["personCount"],
                "fineTotal": payload["stats"]["fineTotal"],
                "compensationTotal": payload["stats"]["compensationTotal"],
            },
            ensure_ascii=False,
        )
    )


if __name__ == "__main__":
    main()
