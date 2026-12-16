#!/usr/bin/env python3
import argparse
import hashlib
import json
import os
import re
from collections import Counter
from datetime import date, datetime
from pathlib import Path

import openpyxl
from openpyxl.utils.datetime import from_excel

from build_data import clean, compact_name, encrypt_payload, parse_date, parse_amount, split_names


COMPANY_RULES = [
    ("省内", "省内销售公司"),
    ("西安", "西安销售公司"),
    ("银川", "银川销售公司"),
    ("青海", "青海销售公司"),
    ("其他", "其他公司"),
]

ROLE_LABELS = {
    "dealer": "经销商",
    "owner": "负责人",
    "store": "门店",
    "salesperson": "业务员",
    "regional_manager": "大区经理",
}

CHINESE_NUMBERS = {
    "一": 1,
    "二": 2,
    "三": 3,
    "四": 4,
    "五": 5,
    "六": 6,
    "七": 7,
    "八": 8,
    "九": 9,
    "十": 10,
}

CROSS_POLICY = {
    "name": "倒窜货管理办法",
    "documentNumber": "金徽酒股份〔2026〕196号",
    "effectiveDate": "2026-06-06",
    "scenarios": [
        {
            "id": "dealer_sales_policy",
            "label": "经销商 · 倒窜货",
            "roles": ["dealer"],
            "kind": "dealer",
            "rules": [
                {"count": 1, "result": "书面警告", "detail": "按倒窜货货值30%罚款，5000元封顶"},
                {"count": 2, "result": "严重警告", "detail": "按倒窜货货值50%罚款，10000元封顶"},
                {"count": 3, "result": "严重处罚", "detail": "按货值100%罚款，15000元封顶；按倒窜货数量5倍扣除奖返利，计入被窜货经销商"},
                {"count": 4, "result": "取缔合作", "detail": "取消代理资格，扣除全部合同保证金及当年度销售奖励，由销售公司按实际收货价回收"},
            ],
            "notes": [
                "甘肃、陕西、青海、宁夏所辖经销商适用上述四档；其他销售公司、地区第一次即按第一档标准处罚。",
                "经分销商发生宴席倒窜货，在本处罚基础上按第九条第二款第1项合并处罚。",
                "情节严重的不论次数直接取缔经销权。",
            ],
        },
        {
            "id": "store_sales_policy",
            "label": "签约门店 · 倒窜货",
            "roles": ["store"],
            "kind": "store",
            "rules": [
                {"count": 1, "below30": "规劝整改", "atLeast30": "整顿整改", "detailBelow": "接受规劝整改且当期免责的不纳入累计；不接受则按收缴数量扣签收奖励，500元封顶", "detailAtLeast": "按倒窜货收缴数量扣签收奖励，1000元封顶"},
                {"count": 2, "below30": "严重警告", "atLeast30": "严重处罚", "detailBelow": "按收缴数量扣签收奖励，2000元封顶", "detailAtLeast": "按收缴数量扣签收奖励，3000元封顶"},
                {"count": 3, "below30": "降级处罚", "atLeast30": "降级处罚", "detailBelow": "降级降档6个月，按收缴数量扣签收奖励，5000元封顶", "detailAtLeast": "降级降档6个月，按收缴数量扣签收奖励，5000元封顶"},
                {"count": 4, "below30": "取缔合作", "atLeast30": "取缔合作", "detailBelow": "终止签约店合作协议，扣除所有未兑付支持费用", "detailAtLeast": "终止签约店合作协议，扣除所有未兑付支持费用"},
            ],
            "notes": [
                "异地开瓶率低于30%和达到或超过30%适用不同处理。",
                "同时查处2个及以上商品时，按数量最高的商品计次。",
                "非甘肃、陕西、青海、宁夏市场均按第一次标准处理。",
            ],
        },
        {
            "id": "dealer_store_liability",
            "label": "经销商 · 门店窜货连带责任",
            "roles": ["dealer"],
            "kind": "store_liability",
            "rules": [
                {"count": 2, "result": "警示通报", "detail": "按已处理门店窜货数量和比例扣转奖返利"},
                {"count": 5, "result": "奖返利扣转20%", "detail": "年度门店窜货3—5家次，扣转20%奖返利"},
                {"count": 8, "result": "奖返利扣转50%", "detail": "年度门店窜货6—8家次，扣转50%奖返利"},
                {"count": 9, "result": "奖返利扣转100%", "detail": "年度门店窜货9家次及以上，扣转100%奖返利"},
            ],
            "notes": ["按责任经销商年度累计门店窜货家次计算，被扣奖励、返利同步计入被窜货区域经销商。"],
        },
        {
            "id": "salesperson_dealer",
            "label": "业务员 · 经销商管理失职",
            "roles": ["salesperson"],
            "kind": "employee",
            "rules": [
                {"count": 1, "result": "通报批评，罚款50元"},
                {"count": 2, "result": "通报批评，罚款100元"},
                {"count": 3, "result": "书面警告，罚款200元"},
                {"count": 4, "result": "书面警告，罚款300元"},
                {"count": 5, "result": "降级、降薪"},
            ],
            "notes": ["第五次后再出现倒窜货，按《员工违规违纪管理办法》第十四条、第十五条执行。"],
        },
        {
            "id": "manager_dealer",
            "label": "大区经理 · 经销商管理失职",
            "roles": ["regional_manager"],
            "kind": "employee",
            "rules": [
                {"count": 1, "result": "通报批评，罚款50元"},
                {"count": 2, "result": "通报批评，罚款100元"},
                {"count": 3, "result": "书面警告，罚款200元"},
                {"count": 4, "result": "书面警告，罚款300元"},
                {"count": 5, "result": "辞退"},
            ],
            "notes": ["大区经理同时承担分管区域经分销商倒窜货管理责任；第五次后再发生按员工违规违纪管理办法执行。"],
        },
        {
            "id": "salesperson_store",
            "label": "业务员 · 签约门店管理失职",
            "roles": ["salesperson"],
            "kind": "employee",
            "rules": [
                {"count": 1, "result": "通报批评，罚款50元"},
                {"count": 2, "result": "通报批评，罚款100元"},
                {"count": 3, "result": "书面警告，罚款200元"},
                {"count": 4, "result": "书面警告，罚款300元"},
                {"count": 5, "result": "降级、降薪"},
            ],
            "notes": ["同一终端门店发生2个及以上商品倒窜货，按数量最高商品计1次。"],
        },
        {
            "id": "manager_store",
            "label": "大区经理 · 签约门店管理失职",
            "roles": ["regional_manager"],
            "kind": "employee",
            "rules": [
                {"count": 1, "result": "不单独追责", "detail": "第一次按表中“/”处理"},
                {"count": 2, "result": "警示"},
                {"count": 3, "result": "通报批评，罚款50元"},
                {"count": 4, "result": "通报批评，罚款100元"},
                {"count": 5, "result": "书面警告，罚款200元"},
            ],
            "notes": ["大区经理对辖区签约终端门店倒窜货承担连带责任。"],
        },
        {
            "id": "dealer_fee_support",
            "label": "经销商 · 用户工程/BC费用倒窜货",
            "roles": ["dealer"],
            "kind": "fee_dealer",
            "rules": [
                {"count": 1, "result": "按红线价100%退赔未落实费用"},
                {"count": 2, "result": "按红线价100%退赔未落实费用"},
                {"count": 3, "result": "按红线价100%退赔未落实费用"},
                {"count": 4, "result": "取缔代理资格", "detail": "并扣除未落实费用"},
            ],
            "notes": ["适用于用户工程及BC联动费用套取、虚报、折价等倒窜货情形。"],
        },
        {
            "id": "store_fee_support",
            "label": "签约门店 · 用户工程/BC费用倒窜货",
            "roles": ["store"],
            "kind": "fee_store",
            "rules": [
                {"count": 1, "result": "按比例扣减未落实费用奖励"},
                {"count": 2, "result": "按比例扣减未落实费用奖励"},
                {"count": 3, "result": "按比例扣减未落实费用奖励"},
                {"count": 4, "result": "解除合作", "detail": "并扣除未落实费用"},
            ],
            "notes": ["适用于签约门店用户工程及BC联动费用倒窜货情形。"],
        },
        {
            "id": "salesperson_fee_support",
            "label": "业务员 · 费用支持类倒窜货",
            "roles": ["salesperson"],
            "kind": "employee",
            "rules": [
                {"count": 1, "result": "通报批评，罚款100元"},
                {"count": 2, "result": "通报批评，罚款200元"},
                {"count": 3, "result": "书面警告，罚款300元"},
                {"count": 4, "result": "书面警告，罚款500元"},
                {"count": 5, "result": "按《员工违规违纪管理办法》处理"},
            ],
            "notes": ["责任区域执行不到位被处罚客户达到5家次及以上给予降职降薪，达到10家次及以上给予辞退。"],
        },
        {
            "id": "manager_fee_support",
            "label": "大区经理 · 费用支持类倒窜货",
            "roles": ["regional_manager"],
            "kind": "employee",
            "rules": [
                {"count": 1, "result": "罚款50元"},
                {"count": 2, "result": "罚款100元"},
                {"count": 3, "result": "通报批评，罚款200元"},
                {"count": 4, "result": "通报批评，罚款300元"},
                {"count": 5, "result": "按《员工违规违纪管理办法》处理"},
            ],
            "notes": ["责任大区被处罚客户达到10家次及以上给予警告，达到20家次及以上给予降职降薪。"],
        },
    ],
}


def normalized_header(value):
    return re.sub(r"[\s\n\r（）()/—\-、，,。]", "", clean(value))


def company_for_sheet(title):
    for prefix, company in COMPANY_RULES:
        if title.startswith(prefix):
            return company
    return title


def record_kind_for_sheet(title):
    if "处罚" in title:
        return "处罚"
    if "规劝" in title:
        return "规劝"
    if "整改" in title:
        return "整改"
    return "记录"


def occurrence_index(value):
    text = clean(value)
    match = re.search(r"第\s*([一二三四五六七八九十0-9]+)\s*次", text)
    if not match:
        match = re.search(r"第\s*([一二三四五六七八九十0-9]+)", text)
    if not match:
        return None
    token = match.group(1)
    if token.isdigit():
        return int(token)
    if token in CHINESE_NUMBERS:
        return CHINESE_NUMBERS[token]
    return None


def product_line_for_sheet(title):
    if "星级、柔和、年份" in title:
        return "综合"
    if "年份" in title:
        return "年份"
    if "柔和" in title:
        return "柔和"
    if "星级" in title:
        return "星级"
    if "西安" in title or "银川" in title:
        return "能量"
    if "青海" in title:
        return "柔和"
    return "综合"


def infer_product_line(product, fallback):
    text = clean(product)
    if "能量" in text:
        return "能量"
    if "柔和" in text:
        return "柔和"
    if re.search(r"星级|五星|四星|三星|星", text):
        return "星级"
    if re.search(r"年份|金徽\s*18|金徽\s*28", text):
        return "年份"
    return fallback


def meaningful(value):
    return bool(clean(value) and clean(value) not in {"/", "-", "—", "√"})


def parse_cross_date(value, default_year=2026):
    if isinstance(value, (int, float)) and 20000 <= value <= 80000:
        converted = from_excel(value)
        if isinstance(converted, (datetime, date)):
            return converted.date().isoformat()
    return parse_date(value, default_year)


def numeric_value(value):
    if isinstance(value, (int, float)):
        return float(value)
    text = clean(value)
    if not text or text in {"/", "√"}:
        return 0.0
    if re.fullmatch(r"-?\d+(?:\.\d+)?", text):
        return float(text)
    match = re.search(r"计?\s*(-?\d+(?:,\d{3})*(?:\.\d+)?)\s*(?:元|箱)?", text)
    return float(match.group(1).replace(",", "")) if match else 0.0


def person_id(name, role):
    digest = hashlib.sha1(
        f"{role}:{compact_name(name)}".encode("utf-8")
    ).hexdigest()[:12]
    return f"p-{digest}"


def case_id(sheet, document_number, dealer, row_number):
    basis = f"{sheet}:{document_number}:{dealer}:{row_number}"
    digest = hashlib.sha1(basis.encode("utf-8")).hexdigest()[:12]
    return f"c-{digest}"


def find_header_row(ws):
    for row_number in range(1, min(ws.max_row, 8) + 1):
        for column in range(1, min(ws.max_column, 4) + 1):
            if normalized_header(ws.cell(row_number, column).value) == "序号":
                return row_number
    return None


def find_column(ws, row_number, predicate):
    for column in range(1, ws.max_column + 1):
        if predicate(normalized_header(ws.cell(row_number, column).value)):
            return column
    return None


def columns_for_sheet(ws, header_row):
    label_row = header_row + 1
    group_row = header_row
    max_column = ws.max_column

    def find_label(predicate):
        return find_column(ws, label_row, predicate) or find_column(
            ws, group_row, predicate
        )

    columns = {
        "serial": find_label(lambda value: "序号" in value),
        "sourceRegion": find_label(lambda value: "窜货源大区" in value),
        "dealer": find_label(lambda value: "窜货经销商" in value),
        "owner": find_label(lambda value: "负责人" in value),
        "store": find_label(lambda value: "窜货门店" in value and "类型" not in value),
        "storeType": find_label(lambda value: "门店类型" in value),
        "count": find_label(lambda value: "窜货次数" in value or "整改次数" in value),
        "targetRegion": find_label(lambda value: "被窜货区域" in value),
        "product": find_label(lambda value: "窜货品名" in value),
        "quantity": find_label(lambda value: value.startswith("数量")),
        "documentDate": find_label(lambda value: "发文日期" in value),
        "documentNumber": find_label(
            lambda value: "发文文号" in value or "整改文号" in value
        ),
        "month": find_label(lambda value: "月份" in value),
        "remark": find_label(lambda value: "备注" in value),
        "salesperson": find_label(
            lambda value: "业务员" in value and "罚款" not in value
        ),
        "regionalManager": find_label(
            lambda value: "大区经理" in value and "罚款" not in value
        ),
    }
    for role in ("salesperson", "regionalManager"):
        base = columns[role]
        columns[f"{role}Action"] = (
            base + 1 if base is not None and base + 1 <= max_column else None
        )
    return columns


def get_value(row, column):
    if not column or column < 1 or column > len(row):
        return ""
    return row[column - 1]


def add_action(case, label, value, column):
    text = clean(value)
    if not meaningful(text):
        return
    key = (label or f"第{column}列", text)
    if key not in case["_actionKeys"]:
        case["_actionKeys"].append(key)
        case["actionItems"].append(
            {"label": label or "处理情况", "value": text}
        )


def collect_actions(case, ws, header_row, row, columns):
    start = (columns["documentNumber"] or columns["documentDate"] or 0) + 1
    label_row = header_row + 1
    group_row = header_row
    skip_columns = {
        column
        for column in (
            columns["month"],
            columns["remark"],
        )
        if column
    }
    for column in range(start, ws.max_column + 1):
        if column in skip_columns:
            continue
        value = row[column - 1]
        if not meaningful(value):
            continue
        if isinstance(value, str) and clean(value) == "√":
            continue
        label = clean(ws.cell(label_row, column).value)
        if not label:
            label = clean(ws.cell(group_row, column).value) or "处理情况"
        label = label.replace("\n", "")
        add_action(case, label, value, column)


def add_person(case, role, name, result, source_column=None):
    text = clean(name)
    if not meaningful(text) or len(text) > 40:
        return
    for part in split_names(text):
        normalized = compact_name(part)
        if not normalized or normalized in {"/", "-", "—"}:
            continue
        case["persons"].append(
            {
                "id": person_id(part, role),
                "name": clean(part),
                "normalizedName": normalized,
                "roleCategory": role,
                "roleLabel": ROLE_LABELS[role],
                "roleDetail": ROLE_LABELS[role],
                "isRegionalManager": role == "regional_manager",
                "result": clean(result) or case["recordKind"],
                "sanctionLevel": 0,
                "sanctionLabel": case["recordKind"],
                "fine": 0.0,
                "compensation": 0.0,
                "sourceYear": case["sourceYear"],
                "sourceColumn": source_column,
            }
        )


def result_for_role(case, role_word):
    for item in case["actionItems"]:
        label = normalized_header(item["label"])
        value = item["value"]
        if role_word not in label:
            continue
        if any(word in label for word in ("收货", "罚款")):
            continue
        if len(value) > 6 or any(
            word in value for word in ("警告", "回收", "处罚", "退赔", "扣除", "取消", "终止")
        ):
            return value
    return ""


def finalize_persons(case, row, columns):
    existing = {
        (person["roleCategory"], person["normalizedName"]) for person in case["persons"]
    }

    def add_once(role, name, result=""):
        text = clean(name)
        if not meaningful(text) or len(text) > 40:
            return
        for part in split_names(text):
            normalized = compact_name(part)
            if (role, normalized) in existing:
                continue
            before = len(case["persons"])
            add_person(case, role, part, result)
            if len(case["persons"]) > before:
                existing.add((role, normalized))

    add_once("dealer", get_value(row, columns["dealer"]), result_for_role(case, "经销商"))
    add_once("owner", get_value(row, columns["owner"]), "负责人")
    add_once("store", get_value(row, columns["store"]), result_for_role(case, "门店"))
    add_once(
        "salesperson",
        get_value(row, columns["salesperson"]),
        clean(get_value(row, columns["salespersonAction"])) or case["recordKind"],
    )
    add_once(
        "regional_manager",
        get_value(row, columns["regionalManager"]),
        clean(get_value(row, columns["regionalManagerAction"])) or case["recordKind"],
    )


def add_product(case, product, quantity, sheet_product_line):
    product_text = clean(product)
    quantity_value = numeric_value(quantity)
    if not product_text and not quantity_value:
        return
    key = (product_text, quantity_value)
    if key in case["_productKeys"]:
        return
    case["_productKeys"].append(key)
    case["products"].append(
        {
            "name": product_text or "产品未注明",
            "quantity": quantity_value,
            "productLine": infer_product_line(product_text, sheet_product_line),
        }
    )


def validate_links(cases, people):
    ids = Counter(case["id"] for case in cases)
    duplicate_ids = [case_id for case_id, count in ids.items() if count > 1]
    if duplicate_ids:
        raise ValueError(f"duplicate case ids: {duplicate_ids[:10]}")
    case_map = {case["id"]: case for case in cases}
    errors = []
    for person in people:
        found = 0
        for case_id_value in person["caseIds"]:
            case = case_map.get(case_id_value)
            if not case:
                errors.append(f"{person['name']}: missing case {case_id_value}")
                continue
            if any(entry["id"] == person["id"] for entry in case["persons"]):
                found += 1
            else:
                errors.append(f"{person['name']}: not present in {case_id_value}")
        if found != person["caseCount"]:
            errors.append(
                f"{person['name']}: caseCount={person['caseCount']} history={found}"
            )
    if errors:
        raise ValueError("invalid person-case links: " + "; ".join(errors[:10]))


def parse_workbook(path):
    wb = openpyxl.load_workbook(path, data_only=True, read_only=False)
    year_match = re.search(r"(20\d{2})", Path(path).name)
    source_year = int(year_match.group(1)) if year_match else date.today().year
    cases = []

    for ws in wb.worksheets:
        header_row = find_header_row(ws)
        if not header_row or ws.max_row <= header_row + 2:
            continue
        columns = columns_for_sheet(ws, header_row)
        if not all(columns.get(key) for key in ("dealer", "product", "quantity")):
            continue
        company = company_for_sheet(ws.title)
        record_kind = record_kind_for_sheet(ws.title)
        sheet_product_line = product_line_for_sheet(ws.title)
        current = None

        for row_number, row in enumerate(
            ws.iter_rows(
                min_row=header_row + 2,
                max_row=ws.max_row,
                max_col=ws.max_column,
                values_only=True,
            ),
            start=header_row + 2,
        ):
            row = list(row)
            if not any(meaningful(value) for value in row):
                continue
            dealer = clean(get_value(row, columns["dealer"]))
            source_region = clean(get_value(row, columns["sourceRegion"]))
            owner = clean(get_value(row, columns["owner"]))
            core_present = any(meaningful(value) for value in (dealer, source_region, owner))

            if core_present or current is None:
                document_number = clean(get_value(row, columns["documentNumber"]))
                document_date = parse_cross_date(
                    get_value(row, columns["documentDate"]), source_year
                )
                current = {
                    "id": case_id(ws.title, document_number, dealer, row_number),
                    "ledgerId": "cross_region",
                    "ledgerName": "倒窜货台账",
                    "sourceSheet": ws.title,
                    "company": company,
                    "recordKind": record_kind,
                    "productLine": sheet_product_line,
                    "sequence": clean(get_value(row, columns["serial"])),
                    "sourceRegion": source_region,
                    "targetRegion": clean(get_value(row, columns["targetRegion"])),
                    "dealerName": dealer,
                    "ownerName": owner,
                    "storeName": clean(get_value(row, columns["store"])),
                    "storeType": clean(get_value(row, columns["storeType"])),
                    "occurrenceLabel": clean(get_value(row, columns["count"])),
                    "occurrenceIndex": occurrence_index(
                        get_value(row, columns["count"])
                    ),
                    "documentName": clean(ws.cell(1, 1).value)
                    or f"{company}{record_kind}倒窜货记录",
                    "documentNumber": document_number
                    or f"{ws.title}-{row_number}",
                    "documentDate": document_date,
                    "month": clean(get_value(row, columns["month"])),
                    "remark": clean(get_value(row, columns["remark"])),
                    "products": [],
                    "actionItems": [],
                    "persons": [],
                    "sourceYear": source_year,
                    "_productKeys": [],
                    "_actionKeys": [],
                    "_rows": [row_number],
                }
                cases.append(current)
            else:
                current["_rows"].append(row_number)
                for key, column in (
                    ("sourceRegion", columns["sourceRegion"]),
                    ("targetRegion", columns["targetRegion"]),
                    ("dealerName", columns["dealer"]),
                    ("ownerName", columns["owner"]),
                    ("storeName", columns["store"]),
                    ("storeType", columns["storeType"]),
                    ("occurrenceLabel", columns["count"]),
                    ("documentNumber", columns["documentNumber"]),
                    ("month", columns["month"]),
                    ("remark", columns["remark"]),
                ):
                    if not clean(current.get(key)) and column:
                        value = clean(get_value(row, column))
                        if meaningful(value):
                            current[key] = value
                            if key == "occurrenceLabel":
                                current["occurrenceIndex"] = occurrence_index(value)
                if not current.get("documentDate") and columns["documentDate"]:
                    current["documentDate"] = parse_cross_date(
                        get_value(row, columns["documentDate"]), source_year
                    )

            add_product(
                current,
                get_value(row, columns["product"]),
                get_value(row, columns["quantity"]),
                sheet_product_line,
            )
            collect_actions(current, ws, header_row, row, columns)
            finalize_persons(current, row, columns)

    for case in cases:
        case.pop("_productKeys", None)
        case.pop("_actionKeys", None)
        case["quantityTotal"] = round(
            sum(item["quantity"] for item in case["products"]), 2
        )
        product_text = "、".join(
            f"{item['name']}{item['quantity']:g}箱" for item in case["products"]
        )
        case["issue"] = (
            f"{case['sourceRegion'] or '来源区域未注明'}"
            f" → {case['targetRegion'] or '目标区域未注明'}："
            f"{case['dealerName'] or '商户未注明'}，{product_text or '产品数量未注明'}"
        )
        case["decision"] = (
            "\n".join(
                f"{item['label']}：{item['value']}"
                for item in case["actionItems"]
            )
            or f"{case['recordKind']}记录"
        )
        case["personCount"] = len(case["persons"])
        case["fineTotal"] = 0.0
        case["compensationTotal"] = 0.0
        case["searchText"] = " ".join(
            filter(
                None,
                [
                    case["company"],
                    case["recordKind"],
                    case["productLine"],
                    case["sourceRegion"],
                    case["targetRegion"],
                    case["dealerName"],
                    case["ownerName"],
                    case["storeName"],
                    case["documentName"],
                    case["documentNumber"],
                    case["issue"],
                    case["decision"],
                    *[item["name"] for item in case["products"]],
                    *[person["name"] for person in case["persons"]],
                ],
            )
        )
        case.pop("_rows", None)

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
            record["roleDetails"].add(person["roleDetail"])
            record["isRegionalManager"] |= person["isRegionalManager"]
            if case["id"] not in record["caseIds"]:
                record["caseIds"].append(case["id"])

    normalized_people = []
    for record in people.values():
        record["roleCategories"] = sorted(record["roleCategories"])
        record["roleLabels"] = sorted(record["roleLabels"])
        record["roleDetails"] = sorted(record["roleDetails"])
        record["highestSanctionLevel"] = 0
        record["caseCount"] = len(record["caseIds"])
        normalized_people.append(record)
    normalized_people.sort(key=lambda item: (-item["caseCount"], item["name"]))
    validate_links(cases, normalized_people)

    dealer_names = {case["dealerName"] for case in cases if case["dealerName"]}
    region_names = {
        value
        for case in cases
        for value in (case["sourceRegion"], case["targetRegion"])
        if value
    }

    return {
        "schemaVersion": 1,
        "ledgerId": "cross_region",
        "ledgerName": "倒窜货台账",
        "kind": "cross_region",
        "heroTitle": "倒窜货处理台账",
        "heroSubtitle": "窜货处罚 · 规劝整改 · 商户与人员累计",
        "generatedAt": datetime.now().astimezone().isoformat(),
        "sourceYear": source_year,
        "sourceFile": Path(path).name,
        "sourceSha256": hashlib.sha256(Path(path).read_bytes()).hexdigest(),
        "policy": CROSS_POLICY,
        "companies": [
            "省内销售公司",
            "西安销售公司",
            "银川销售公司",
            "青海销售公司",
            "其他公司",
        ],
        "recordKinds": ["处罚", "整改", "规劝"],
        "roleOptions": ROLE_LABELS,
        "cases": cases,
        "people": normalized_people,
        "stats": {
            "caseCount": len(cases),
            "personCount": len(normalized_people),
            "dealerCount": len(dealer_names),
            "quantityTotal": round(
                sum(case["quantityTotal"] for case in cases), 2
            ),
            "regionCount": len(region_names),
            "byCompany": dict(Counter(case["company"] for case in cases)),
            "byRecordKind": dict(Counter(case["recordKind"] for case in cases)),
            "byProductLine": dict(Counter(case["productLine"] for case in cases)),
        },
        "people": normalized_people,
    }


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("workbook")
    parser.add_argument(
        "--output",
        default=Path(__file__).resolve().parents[1] / "public" / "data-cross.enc",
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
    print(json.dumps(payload["stats"], ensure_ascii=False))


if __name__ == "__main__":
    main()
