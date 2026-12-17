#!/usr/bin/env python3
import argparse
import json
from collections import Counter, defaultdict

import openpyxl

from build_cross_region_data import (
    ROLE_LABELS,
    classify_special_usage,
    columns_for_sheet,
    compact_merchant,
    find_header_row,
    get_value,
    numeric_value,
    special_recipient,
    split_owner_names,
)
from build_data import clean, compact_name, split_names


ROLE_COLUMNS = {
    "dealer": "dealer",
    "owner": "owner",
    "store": "store",
    "salesperson": "salesperson",
    "regional_manager": "regionalManager",
}


def source_role_names(path):
    workbook = openpyxl.load_workbook(path, data_only=True, read_only=False)
    names = defaultdict(set)
    occurrences = Counter()
    for sheet in workbook.worksheets:
        header_row = find_header_row(sheet)
        if not header_row or sheet.max_row <= header_row + 2:
            continue
        columns = columns_for_sheet(sheet, header_row)
        for role, key in ROLE_COLUMNS.items():
            column = columns.get(key)
            if not column:
                continue
            for row_number in range(header_row + 2, sheet.max_row + 1):
                value = sheet.cell(row_number, column).value
                text = clean(value)
                if not text or text in {"/", "-", "—", "√"}:
                    continue
                row = [
                    sheet.cell(row_number, column_index).value
                    for column_index in range(1, sheet.max_column + 1)
                ]
                document_number = clean(get_value(row, columns["documentNumber"]))
                if (
                    sheet.title == "省内公司柔和规劝"
                    and document_number == "JHJGQ/2026-59"
                    and role == "dealer"
                    and compact_merchant(text) == "金诚云汇"
                ):
                    continue
                if (
                    sheet.title == "省内公司柔和规劝"
                    and document_number == "JHJGQ/2026-59"
                    and role == "store"
                    and compact_merchant(text) == "兰州和瑞天贵商贸有限责任公司"
                ):
                    continue
                if role == "store" and classify_special_usage(text):
                    recipient = special_recipient(text)
                    if recipient:
                        names["salesperson"].add(compact_name(recipient))
                        occurrences[("salesperson", compact_name(recipient))] += 1
                    continue
                if role == "owner":
                    owner_names = split_owner_names(text)
                    for owner_name in owner_names:
                        names[role].add(owner_name)
                        occurrences[(role, owner_name)] += 1
                    continue
                for part in split_names(text):
                    normalized = (
                        compact_merchant(part)
                        if role == "dealer"
                        else compact_name(part)
                    )
                    if normalized:
                        names[role].add(normalized)
                        occurrences[(role, normalized)] += 1
    return names, occurrences


def source_quantity_total(path):
    workbook = openpyxl.load_workbook(path, data_only=True, read_only=False)
    total = 0.0
    for sheet in workbook.worksheets:
        header_row = find_header_row(sheet)
        if not header_row or sheet.max_row <= header_row + 2:
            continue
        columns = columns_for_sheet(sheet, header_row)
        if not all(columns.get(key) for key in ("dealer", "product", "quantity")):
            continue
        for row_number in range(header_row + 2, sheet.max_row + 1):
            row = [
                sheet.cell(row_number, column_index).value
                for column_index in range(1, sheet.max_column + 1)
            ]
            total += numeric_value(get_value(row, columns["quantity"]))
    return round(total, 2)


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("workbook")
    parser.add_argument("payload")
    args = parser.parse_args()

    expected, _ = source_role_names(args.workbook)
    expected_quantity = source_quantity_total(args.workbook)
    payload = json.load(open(args.payload, encoding="utf-8"))
    people = payload["people"]
    cases = payload["cases"]
    case_map = {case["id"]: case for case in cases}
    ids = Counter(case["id"] for case in cases)

    actual = defaultdict(set)
    actual_owner_names = set()
    issues = []
    for person in people:
        for role in person["roleCategories"]:
            actual[role].add(person["normalizedName"])
            if role == "dealer":
                for alias in person.get("aliases") or []:
                    actual[role].add(compact_name(alias))
                actual_owner_names.update(person.get("ownerNames") or [])
        found = 0
        for case_id in person["caseIds"]:
            case = case_map.get(case_id)
            if not case:
                issues.append(f"{person['name']}: 案件引用不存在 {case_id}")
                continue
            if any(entry["id"] == person["id"] for entry in case["persons"]):
                found += 1
            else:
                issues.append(f"{person['name']}: 未出现在案件 {case_id} 人员中")
        if found != person["caseCount"]:
            issues.append(
                f"{person['name']}: 记录数 {person['caseCount']}，可展开明细 {found}"
            )

    duplicate_ids = [case_id for case_id, count in ids.items() if count > 1]
    for case_id in duplicate_ids:
        issues.append(f"重复案件ID: {case_id}")
    if abs(float(payload.get("stats", {}).get("quantityTotal", 0)) - expected_quantity) > 0.01:
        issues.append(
            f"窜货数量合计不一致: 来源{expected_quantity}箱，看板{payload.get('stats', {}).get('quantityTotal', 0)}箱"
        )

    dealer_cases = defaultdict(list)
    for case in cases:
        owner_text = "、".join(split_owner_names(case.get("originalOwnerName")))
        dealer_cases[(case["company"], case.get("calculationUnit"), owner_text)].append(
            case
        )
    separate_pairs = {
        frozenset(("临潭县玉恒商贸有限公司", "临潭县吉福批发部")),
    }
    unexpected_merges = []
    unexpected_splits = []
    for key, grouped_cases in dealer_cases.items():
        if not key[2]:
            continue
        by_original = defaultdict(set)
        for case in grouped_cases:
            original = compact_merchant(case.get("originalDealerName"))
            if original:
                by_original[original].add(case.get("dealerName") or "")
        originals = sorted(by_original)
        for left_index, left in enumerate(originals):
            for right in originals[left_index + 1 :]:
                left_canonical = next(iter(by_original[left]), "")
                right_canonical = next(iter(by_original[right]), "")
                must_separate = frozenset((left, right)) in separate_pairs
                if must_separate and left_canonical == right_canonical:
                    unexpected_merges.append(
                        f"{key[0]}/{key[1]}/{key[2]}: {left} 与 {right} 不应合并"
                    )
                if not must_separate and left_canonical != right_canonical:
                    unexpected_splits.append(
                        f"{key[0]}/{key[1]}/{key[2]}: {left} 与 {right} 未按同负责人合并"
                    )
    for item in unexpected_merges:
        issues.append(item)
    for item in unexpected_splits:
        issues.append(item)

    role_report = {}
    for role, label in ROLE_LABELS.items():
        missing = sorted(expected[role] - actual[role])
        extra = sorted(actual[role] - expected[role])
        role_report[role] = {
            "label": label,
            "sourceUniqueNames": len(expected[role]),
            "dashboardUniqueNames": len(actual[role]),
            "missing": missing[:20],
            "missingCount": len(missing),
            "extra": extra[:20],
            "extraCount": len(extra),
        }
        for name in missing:
            issues.append(f"{label}漏收: {name}")
        for name in extra:
            issues.append(f"{label}无来源列: {name}")

    owner_missing = sorted(expected["owner"] - actual_owner_names)
    owner_extra = sorted(actual_owner_names - expected["owner"])
    for name in owner_missing:
        issues.append(f"负责人未归到经销商主体: {name}")
    for name in owner_extra:
        issues.append(f"负责人别名无来源: {name}")

    unit_issues = []
    for case in cases:
        if case["company"] in {"省内销售公司", "西安销售公司"}:
            allowed = {
                "省内销售公司": {"星级产品事业部", "柔和产品事业部", "年份产品事业部"},
                "西安销售公司": {"能量产品事业部", "金奖事业部", ""},
            }[case["company"]]
            if case.get("businessUnit", "") not in allowed:
                unit_issues.append(f"{case['documentNumber']} 事业部异常: {case.get('businessUnit')}")
        elif case.get("businessUnit"):
            unit_issues.append(f"{case['documentNumber']} 不应有事业部分类: {case['businessUnit']}")

    multi_role = [
        (person["name"], person["roleCategories"])
        for person in people
        if len(person["roleCategories"]) > 1
    ]
    print(
        json.dumps(
            {
                "cases": len(cases),
                "people": len(people),
                "duplicateCaseIds": len(duplicate_ids),
                "issues": len(issues),
                "issueSamples": issues[:30],
                "multiRolePeople": len(multi_role),
                "roleReport": role_report,
                "ownerCoverage": {
                    "sourceUniqueNames": len(expected["owner"]),
                    "coveredNames": len(expected["owner"]) - len(owner_missing),
                    "missing": owner_missing[:20],
                    "extra": owner_extra[:20],
                },
                "businessUnitIssues": unit_issues[:20],
                "sourceQuantityTotal": expected_quantity,
                "dashboardQuantityTotal": payload.get("stats", {}).get("quantityTotal", 0),
                "unexpectedDealerMerges": unexpected_merges[:20],
                "unexpectedDealerSplits": unexpected_splits[:20],
            },
            ensure_ascii=False,
            indent=2,
        )
    )


if __name__ == "__main__":
    main()
