const ENVELOPE_CONTEXT = new TextEncoder().encode("inspection-dashboard-v1");
const LEVEL_LABELS = {
  1: "通报批评",
  2: "书面警告",
  3: "降职（级）、降薪",
  4: "辞退",
  [-1]: "其他/需人工确认",
  0: "无纪律处分",
};

const state = {
  datasets: null,
  data: null,
  ledger: "violation",
  casesById: new Map(),
  view: "cases",
  installPrompt: null,
  pages: { cases: 1, people: 1 },
  pageSize: { cases: 20, people: 30 },
  filters: {
    company: "",
    businessUnit: "",
    specialType: "",
    role: "",
    person: "",
    sanction: "",
    query: "",
  },
};

const el = (id) => document.getElementById(id);
const encoder = new TextEncoder();
const decoder = new TextDecoder();

function base64ToBytes(value) {
  const binary = atob(value);
  return Uint8Array.from(binary, (char) => char.charCodeAt(0));
}

function escapeHtml(value) {
  return String(value ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#039;");
}

function formatDate(value) {
  if (!value) return "日期未识别";
  const parts = String(value).slice(0, 10).split("-");
  if (parts.length !== 3) return escapeHtml(value);
  return `${parts[0]}.${parts[1]}.${parts[2]}`;
}

function formatMoney(value) {
  const amount = Number(value || 0);
  if (!amount) return "—";
  return `¥${amount.toLocaleString("zh-CN", {
    minimumFractionDigits: amount % 1 ? 2 : 0,
    maximumFractionDigits: 2,
  })}`;
}

function formatDateTime(value) {
  if (!value) return "";
  const parsed = new Date(value);
  if (Number.isNaN(parsed.getTime())) return escapeHtml(value);
  return parsed.toLocaleString("zh-CN", {
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
  });
}

function roleLabel(role) {
  return {
    dealer: "经销商",
    owner: "负责人",
    store: "门店",
    salesperson: "业务员",
    regional_manager: "大区经理",
    management: "管理人员",
    executive: "高管",
    other: "其他",
  }[role] || role;
}

function sanctionBadge(level) {
  const safeLevel = Number(level);
  const label = LEVEL_LABELS[safeLevel] || LEVEL_LABELS[-1];
  return `<span class="sanction-chip level-${safeLevel}">${escapeHtml(label)}</span>`;
}

function caseBadge(item) {
  if (state.data.kind === "cross_region") {
    const level = { 处罚: 3, 规劝: 1, 整改: 2 }[item.recordKind] ?? 0;
    return `<span class="sanction-chip level-${level}">${escapeHtml(item.recordKind)}</span>`;
  }
  const topLevel = Math.max(
    ...(item.persons || []).map((person) => Number(person.sanctionLevel || 0)),
    -1,
  );
  return sanctionBadge(topLevel);
}

function roleDisplay(person) {
  const details = person.roleDetails || [];
  if (details.length) return details.join("、");
  return (person.roleLabels || [person.roleLabel]).join("、");
}

function pluralRoleDisplay(person) {
  const labels = [...new Set([...(person.roleLabels || []), ...(person.roleDetails || [])])];
  return labels.join("、") || "被处理人";
}

async function decryptEnvelope(envelope, password) {
  const salt = base64ToBytes(envelope.salt);
  const iv = base64ToBytes(envelope.iv);
  const ciphertext = base64ToBytes(envelope.ciphertext);
  const material = await crypto.subtle.importKey(
    "raw",
    encoder.encode(password),
    "PBKDF2",
    false,
    ["deriveKey"],
  );
  const key = await crypto.subtle.deriveKey(
    {
      name: "PBKDF2",
      salt,
      iterations: envelope.iterations,
      hash: "SHA-256",
    },
    material,
    { name: "AES-GCM", length: 256 },
    false,
    ["decrypt"],
  );
  const plaintext = await crypto.subtle.decrypt(
    { name: "AES-GCM", iv, additionalData: ENVELOPE_CONTEXT },
    key,
    ciphertext,
  );
  return JSON.parse(decoder.decode(plaintext));
}

async function loadDataset(url, password) {
  const response = await fetch(url, { cache: "no-store" });
  if (!response.ok) throw new Error("台账数据加载失败");
  const envelope = await response.json();
  return decryptEnvelope(envelope, password);
}

async function login(password) {
  const [violation, crossRegion] = await Promise.all([
    loadDataset("./data.enc", password),
    loadDataset("./data-cross.enc", password),
  ]);
  return { violation, cross_region: crossRegion };
}

function optionHtml(value, label) {
  return `<option value="${escapeHtml(value)}">${escapeHtml(label)}</option>`;
}

function activateLedger(ledgerId) {
  const dataset = state.datasets[ledgerId];
  if (!dataset) return;
  state.ledger = ledgerId;
  state.data = dataset;
  state.filters = {
    company: "",
    businessUnit: "",
    specialType: "",
    role: "",
    person: "",
    sanction: "",
    query: "",
  };
  state.pages = { cases: 1, people: 1 };
  closeDrawer();
  el("ledger-switcher").value = ledgerId;
  el("company-filter").value = "";
  el("role-filter").value = "";
  el("person-filter").value = "";
  el("sanction-filter").value = "";
  el("search-filter").value = "";

  state.casesById = new Map(state.data.cases.map((item) => [item.id, item]));
  const companies = state.data.companies || [];
  el("company-filter").innerHTML =
    '<option value="">全部公司</option>' +
    companies
      .map((company) => `<option value="${escapeHtml(company)}">${escapeHtml(company)}</option>`)
      .join("");

  const isCross = state.data.kind === "cross_region";
  el("assessment-nav").hidden = !isCross;
  if (!isCross && state.view === "assessment") switchView("cases");
  const roleOptions = isCross
    ? Object.entries(state.data.roleOptions || {})
    : [
        ["dealer", "经销商"],
        ["regional_manager", "大区经理"],
        ["salesperson", "业务员"],
        ["management", "管理人员"],
        ["executive", "高管"],
        ["other", "其他"],
      ];
  el("role-filter").innerHTML =
    '<option value="">全部人员</option>' +
    roleOptions.map(([value, label]) => optionHtml(value, label)).join("");

  if (isCross) {
    el("sanction-filter").innerHTML =
      '<option value="">全部类型</option>' +
      (state.data.recordKinds || [])
        .map((kind) => optionHtml(kind, kind))
        .join("");
  } else {
    el("sanction-filter").innerHTML = [
      '<option value="">全部处分</option>',
      optionHtml("1", "通报批评"),
      optionHtml("2", "书面警告"),
      optionHtml("3", "降职（级）、降薪"),
      optionHtml("4", "辞退"),
      optionHtml("-1", "其他/需人工确认"),
    ].join("");
  }

  el("ledger-hierarchy").hidden = !isCross;
  el("company-select-field").hidden = isCross;
  el("sanction-select-field").hidden = isCross;
  if (isCross) {
    renderHierarchyTabs();
  }

  document.title = "市场督察部工作台账";
  el("hero-title").textContent = isCross ? state.data.heroTitle : "违规违纪处理台账";
  el("hero-subtitle").textContent = isCross
    ? state.data.heroSubtitle
    : "案件处理 · 人员累计 · 处分升级规则";
  el("hero-topnote").textContent = isCross
    ? "倒窜货案件处理数据"
    : "违规违纪案件处理数据";
  el("case-type-header").textContent = isCross ? "处理类型" : "处分";
  el("case-amount-header").textContent = isCross ? "涉及数量" : "罚款/退赔";
  el("person-primary-header").textContent = isCross ? "处理类型" : "最高处分";
  el("person-fine-header").textContent = isCross ? "窜货数量" : "罚款";
  el("person-comp-header").textContent = isCross ? "涉及公司" : "退赔";
  el("person-rule-header").textContent = isCross ? "累计提示" : "规则提示";
  document.querySelector('[data-view="cases"]').textContent = isCross ? "处理记录" : "案件台账";
  document.querySelector('[data-view="people"]').textContent = isCross ? "对象累计" : "人员累计";
  document.querySelector("#cases-view h2").textContent = isCross ? "处理记录" : "案件台账";
  document.querySelector("#people-view h2").textContent = isCross ? "对象累计" : "人员累计";

  renderPersonOptions();
  el("source-period").textContent = isCross
    ? `${state.data.sourceYear}年度 · 倒窜货`
    : `${state.data.sourceYear}年度台账`;
  el("last-updated").textContent = `数据更新：${formatDateTime(state.data.generatedAt)} · 来源：${state.data.sourceFile}`;
  if (isCross) {
    if (!el("assessment-date").value) {
      el("assessment-date").value = localDateString();
    }
    renderAssessmentOptions();
  }
  renderAll();
}

function renderPersonOptions() {
  const people = (state.data?.people || []).filter((person) =>
    state.filters.role ? personMatchesRole({ ...person, roleCategory: null }, state.filters.role) : true,
  );
  const options = [];
  for (const person of people) {
    options.push(`<option value="${escapeHtml(person.name)}"></option>`);
    if (state.data?.kind === "cross_region" && person.roleCategories?.includes("dealer")) {
      for (const alias of person.aliases || []) {
        options.push(
          `<option value="${escapeHtml(alias)}" label="${escapeHtml(person.name)} · 历史商号"></option>`,
        );
      }
    }
  }
  el("person-options").innerHTML = options.join("");
}

function syncPersonOptionsToRole() {
  renderPersonOptions();
  const current = state.filters.person;
  if (!current) return;
  const allowed = new Set(
    [...el("person-options").options].map((option) => option.value.toLowerCase()),
  );
  if (!allowed.has(current.toLowerCase())) {
    state.filters.person = "";
    el("person-filter").value = "";
  }
}

function activeFilters() {
  return Object.entries(state.filters).filter(([, value]) => value !== "");
}

function renderHierarchyTabs() {
  if (state.data.kind !== "cross_region") return;
  const companies = ["", ...(state.data.companies || [])];
  el("company-tabs").innerHTML = companies
    .map(
      (company) =>
        `<button class="hierarchy-tab ${state.filters.company === company ? "active" : ""}" data-company-tab="${escapeHtml(company)}" type="button">${escapeHtml(company || "全部公司")}</button>`,
    )
    .join("");
  const kinds = ["", ...(state.data.recordKinds || [])];
  el("record-kind-tabs").innerHTML = kinds
    .map(
      (kind) =>
        `<button class="hierarchy-tab ${state.filters.sanction === kind ? "active" : ""}" data-kind-tab="${escapeHtml(kind)}" type="button">${escapeHtml(kind || "全部类型")}</button>`,
    )
    .join("");
  const units =
    state.data.businessUnitOptionsByCompany?.[state.filters.company] || [];
  if (state.filters.businessUnit && !units.includes(state.filters.businessUnit)) {
    state.filters.businessUnit = "";
  }
  el("business-unit-hierarchy").hidden = units.length === 0;
  el("business-unit-tabs").innerHTML = units.length
    ? [
        `<button class="hierarchy-tab ${!state.filters.businessUnit ? "active" : ""}" data-business-unit-tab="" type="button">全部事业部</button>`,
        ...units.map(
          (unit) =>
            `<button class="hierarchy-tab ${state.filters.businessUnit === unit ? "active" : ""}" data-business-unit-tab="${escapeHtml(unit)}" type="button">${escapeHtml(unit.replace("产品事业部", ""))}</button>`,
        ),
      ].join("")
    : "";
  const specialTypes = state.data.specialTypes || [];
  if (state.filters.specialType && !specialTypes.includes(state.filters.specialType)) {
    state.filters.specialType = "";
  }
  el("special-type-hierarchy").hidden = specialTypes.length === 0;
  el("special-type-tabs").innerHTML = [
    `<button class="hierarchy-tab ${!state.filters.specialType ? "active" : ""}" data-special-type-tab="" type="button">全部记录</button>`,
    ...specialTypes.map(
      (type) =>
        `<button class="hierarchy-tab ${state.filters.specialType === type ? "active" : ""}" data-special-type-tab="${escapeHtml(type)}" type="button">${escapeHtml(type.replace("倒窜货", ""))}</button>`,
    ),
  ].join("");
}

function personMatchesRole(person, role) {
  if (!role) return true;
  if (role === "regional_manager") return person.isRegionalManager;
  return person.roleCategory === role || (person.roleCategories || []).includes(role);
}

function visibleCasePeople(item) {
  let people = item.persons || [];
  if (state.filters.role) {
    people = people.filter((person) =>
      personMatchesRole({ ...person, roleCategory: person.roleCategory }, state.filters.role),
    );
  }
  if (state.filters.person) {
    const needle = state.filters.person.toLowerCase();
    people = people.filter((person) =>
      [
        person.name,
        ...(person.aliases || []),
        ...(person.ownerNames || []),
      ].some((value) => value.toLowerCase().includes(needle)),
    );
  }
  return people;
}

function caseMatches(item) {
  const { company, businessUnit, specialType, role, person, sanction, query } = state.filters;
  const isCross = state.data.kind === "cross_region";
  if (company && item.company !== company) return false;
  if (businessUnit && item.businessUnit !== businessUnit) return false;
  if (specialType && item.specialType !== specialType) return false;
  if (query) {
    const haystack = `${item.searchText || ""} ${item.documentName || ""} ${item.documentNumber || ""}`.toLowerCase();
    if (!haystack.includes(query.toLowerCase())) return false;
  }
  if (person) {
    const needle = person.toLowerCase();
    if (
      !(item.persons || []).some((p) =>
        [p.name, ...(p.aliases || []), ...(p.ownerNames || [])].some((value) =>
          value.toLowerCase().includes(needle),
        ),
      )
    ) {
      return false;
    }
  }
  if (role && !(item.persons || []).some((p) => personMatchesRole(p, role))) return false;
  if (sanction) {
    if (isCross) {
      if (item.recordKind !== sanction) return false;
    } else if (!(item.persons || []).some((p) => Number(p.sanctionLevel) === Number(sanction))) {
      return false;
    }
  }
  return true;
}

function relatedCases(person) {
  return (person.caseIds || []).map((id) => state.casesById.get(id)).filter(Boolean);
}

function personMatches(person) {
  const { company, businessUnit, specialType, role, person: personQuery, sanction, query } = state.filters;
  const isCross = state.data.kind === "cross_region";
  if (personQuery) {
    const needle = personQuery.toLowerCase();
    const terms = [person.name, ...(person.aliases || []), ...(person.ownerNames || [])];
    if (!terms.some((value) => value.toLowerCase().includes(needle))) return false;
  }
  if (role && !personMatchesRole({ ...person, roleCategory: null }, role)) return false;
  const cases = relatedCases(person);
  if (company && !cases.some((item) => item.company === company)) return false;
  if (businessUnit && !cases.some((item) => item.businessUnit === businessUnit)) {
    return false;
  }
  if (specialType && !cases.some((item) => item.specialType === specialType)) {
    return false;
  }
  if (sanction) {
    if (isCross) {
      if (!cases.some((item) => item.recordKind === sanction)) return false;
    } else {
      const levels = cases.flatMap((item) =>
        (item.persons || []).filter((p) => p.id === person.id).map((p) => Number(p.sanctionLevel)),
      );
      if (!levels.includes(Number(sanction))) return false;
    }
  }
  if (query) {
    const haystack = `${person.name} ${person.roleDetails?.join(" ") || ""} ${cases
      .map((item) => item.searchText || "")
      .join(" ")}`.toLowerCase();
    if (!haystack.includes(query.toLowerCase())) return false;
  }
  return true;
}

function renderStats(cases) {
  if (state.data.kind === "cross_region") {
    const dealers = new Set(cases.map((item) => item.dealerName).filter(Boolean));
    const quantity = cases.reduce((sum, item) => sum + Number(item.quantityTotal || 0), 0);
    const regions = new Set(
      cases.flatMap((item) => [item.sourceRegion, item.targetRegion]).filter(Boolean),
    );
    const crossStats = [
      ["处理记录", cases.length],
      ["涉及经销商", dealers.size],
      ["窜货数量", `${quantity.toLocaleString("zh-CN")}箱`],
      ["涉及区域", regions.size],
    ];
    el("stat-grid").innerHTML = crossStats
      .map(
        ([label, value]) =>
          `<div class="stat-card"><span>${escapeHtml(label)}</span><strong>${escapeHtml(value)}</strong></div>`,
      )
      .join("");
    return;
  }
  const people = new Set(
    cases.flatMap((item) => (item.persons || []).map((person) => person.id)),
  );
  const fine = cases.reduce((sum, item) => sum + Number(item.fineTotal || 0), 0);
  const compensation = cases.reduce(
    (sum, item) => sum + Number(item.compensationTotal || 0),
    0,
  );
  const stats = [
    ["案件", cases.length],
    ["被处理人", people.size],
    ["罚款", formatMoney(fine)],
    ["退赔", formatMoney(compensation)],
  ];
  el("stat-grid").innerHTML = stats
    .map(
      ([label, value]) =>
        `<div class="stat-card"><span>${escapeHtml(label)}</span><strong>${escapeHtml(value)}</strong></div>`,
    )
    .join("");
}

function renderFilterSummary() {
  const labels = [];
  if (state.filters.company) labels.push(`公司：${state.filters.company}`);
  if (state.filters.businessUnit) labels.push(`事业部：${state.filters.businessUnit}`);
  if (state.filters.specialType) labels.push(`专项：${state.filters.specialType}`);
  if (state.filters.role) labels.push(`身份：${roleLabel(state.filters.role)}`);
  if (state.filters.person) labels.push(`被处理人：${state.filters.person}`);
  if (state.filters.sanction) {
    const label =
      state.data.kind === "cross_region"
        ? state.filters.sanction
        : LEVEL_LABELS[state.filters.sanction];
    labels.push(`${state.data.kind === "cross_region" ? "类型" : "处分"}：${label}`);
  }
  if (state.filters.query) labels.push(`检索：${state.filters.query}`);
  el("active-filter-summary").innerHTML = labels
    .map((label) => `<span class="filter-chip">${escapeHtml(label)}</span>`)
    .join("");
}

function renderCases(cases) {
  el("case-result-count").textContent = `共 ${cases.length} 条`;
  el("case-empty").hidden = cases.length > 0;
  const pageCount = Math.max(1, Math.ceil(cases.length / state.pageSize.cases));
  state.pages.cases = Math.min(state.pages.cases, pageCount);
  const start = (state.pages.cases - 1) * state.pageSize.cases;
  const visibleCases = cases.slice(start, start + state.pageSize.cases);
  el("case-table-body").innerHTML = visibleCases
    .map((item) => {
      const people = visibleCasePeople(item);
      const isCross = state.data.kind === "cross_region";
      const amountText = isCross
        ? `${Number(item.quantityTotal || 0).toLocaleString("zh-CN")}箱`
        : `${formatMoney(item.fineTotal)} / ${formatMoney(item.compensationTotal)}`;
      return `<tr data-case-id="${escapeHtml(item.id)}">
        <td>${formatDate(item.documentDate)}</td>
        <td>${escapeHtml(item.company)}<br><small>${escapeHtml([item.sourceSheet, isCross ? (item.businessUnit || item.calculationUnit) : "", isCross && item.dealerSelfSale ? "经销商自销" : "", isCross && item.specialType ? `${item.specialType}${item.specialSubtype ? `·${item.specialSubtype}` : ""}` : ""].filter(Boolean).join(" · "))}</small></td>
        <td>${escapeHtml(item.documentNumber || "—")}</td>
        <td><span class="case-issue">${escapeHtml(item.issue || "—")}</span></td>
        <td><div class="person-chips">${people
          .slice(0, 4)
          .map((person) => `<span class="person-chip">${escapeHtml(person.name)}</span>`)
          .join("")}${people.length > 4 ? `<span class="person-chip">+${people.length - 4}</span>` : ""}</div></td>
        <td>${caseBadge(item)}</td>
        <td><span class="${isCross || item.fineTotal || item.compensationTotal ? "money-positive" : "money-zero"}">${escapeHtml(amountText)}</span></td>
      </tr>`;
    })
    .join("");
  el("case-card-list").innerHTML = visibleCases
    .map((item) => {
      const people = visibleCasePeople(item).slice(0, 4).map((person) => person.name).join("、");
      return `<button class="case-card" data-case-id="${escapeHtml(item.id)}">
        <header><h3>${escapeHtml(item.company)} · ${formatDate(item.documentDate)}</h3>${caseBadge(item)}</header>
        <p>${escapeHtml(item.issue || "—")}</p>
        <div class="card-meta"><span class="person-chip">${escapeHtml(people || "—")}</span>${state.data.kind === "cross_region" ? `<span class="person-chip">${escapeHtml(item.businessUnit || item.calculationUnit)}</span>` : ""}${state.data.kind === "cross_region" && item.dealerSelfSale ? '<span class="person-chip">经销商自销</span>' : ""}${state.data.kind === "cross_region" && item.specialType ? `<span class="person-chip">${escapeHtml(`${item.specialType}${item.specialSubtype ? `·${item.specialSubtype}` : ""}`)}</span>` : ""}<span class="person-chip">${escapeHtml(item.documentNumber || "文号未识别")}</span></div>
      </button>`;
    })
    .join("");
  renderPagination("case", state.pages.cases, pageCount);
}

function renderPeople(people) {
  el("people-result-count").textContent = `共 ${people.length} 人`;
  el("people-empty").hidden = people.length > 0;
  const pageCount = Math.max(1, Math.ceil(people.length / state.pageSize.people));
  state.pages.people = Math.min(state.pages.people, pageCount);
  const start = (state.pages.people - 1) * state.pageSize.people;
  const visiblePeople = people.slice(start, start + state.pageSize.people);
  el("people-table-body").innerHTML = visiblePeople
    .map((person) => {
      const isCross = state.data.kind === "cross_region";
      const cases = relatedCases(person);
      const flag = person.caseCount > 1
        ? `${person.caseCount}次记录，${isCross ? "可查看累计处罚" : "需关注累计升级"}`
        : "单次记录";
      if (isCross) {
        const kinds = [...new Set(cases.map((item) => item.recordKind))];
        const quantity = cases.reduce(
          (sum, item) =>
            sum +
            Number(
              item.quantityTotal ||
                (item.persons || [])
                  .filter((entry) => entry.id === person.id)
                  .reduce((total, entry) => total + Number(entry.quantity || 0), 0),
            ),
          0,
        );
        const companies = [...new Set(cases.map((item) => item.company))];
        const unitSummary = Object.entries(person.businessUnitCounts || {})
          .map(([unit, count]) => `${unit.replace("产品事业部", "")}${count}次`)
          .join(" / ");
        return `<tr data-person-id="${escapeHtml(person.id)}">
          <td><strong>${escapeHtml(person.name)}</strong></td>
          <td>${escapeHtml(pluralRoleDisplay(person))}</td>
          <td>${person.caseCount}</td>
          <td><span class="rule-flag">${escapeHtml(kinds.join(" / ") || "记录")}</span></td>
          <td>${quantity ? `${quantity.toLocaleString("zh-CN")}箱` : "—"}</td>
          <td>${escapeHtml(companies.slice(0, 2).join("、") || "—")}</td>
          <td><span class="rule-flag">${escapeHtml(unitSummary || flag)}</span></td>
        </tr>`;
      }
      return `<tr data-person-id="${escapeHtml(person.id)}">
        <td><strong>${escapeHtml(person.name)}</strong></td>
        <td>${escapeHtml(pluralRoleDisplay(person))}</td>
        <td>${person.caseCount}</td>
        <td>${sanctionBadge(person.highestSanctionLevel || 0)}</td>
        <td>${formatMoney(person.fine)}</td>
        <td>${formatMoney(person.compensation)}</td>
        <td><span class="rule-flag">${escapeHtml(flag)}</span></td>
      </tr>`;
    })
    .join("");
  el("people-card-list").innerHTML = visiblePeople
    .map((person) => {
      if (state.data.kind === "cross_region") {
        const cases = relatedCases(person);
        const kinds = [...new Set(cases.map((item) => item.recordKind))];
        const unitSummary = Object.entries(person.businessUnitCounts || {})
          .map(([unit, count]) => `${unit.replace("产品事业部", "")}${count}次`)
          .join(" / ");
        return `<button class="person-card" data-person-id="${escapeHtml(person.id)}">
          <header><div><p class="eyebrow">${escapeHtml(pluralRoleDisplay(person))}</p><h3>${escapeHtml(person.name)}</h3></div><span class="rule-flag">${escapeHtml(kinds.join(" / ") || "记录")}</span></header>
          <p>记录 ${person.caseCount} 次${unitSummary ? ` · ${unitSummary}` : ""}</p>
          <div class="card-meta"><span class="rule-flag">按事业部/产品线分别累计</span></div>
        </button>`;
      }
      return `<button class="person-card" data-person-id="${escapeHtml(person.id)}">
        <header><div><p class="eyebrow">${escapeHtml(pluralRoleDisplay(person))}</p><h3>${escapeHtml(person.name)}</h3></div>${sanctionBadge(person.highestSanctionLevel || 0)}</header>
        <p>记录 ${person.caseCount} 次 · 罚款 ${formatMoney(person.fine)} · 退赔 ${formatMoney(person.compensation)}</p>
        <div class="card-meta"><span class="rule-flag">${person.caseCount > 1 ? "需关注累计升级" : "单次记录"}</span></div>
      </button>`;
    })
    .join("");
  renderPagination("people", state.pages.people, pageCount);
}

function renderPagination(prefix, page, pageCount) {
  const container = el(`${prefix}-pagination`);
  container.hidden = pageCount <= 1;
  el(`${prefix}-page-info`).textContent = `第 ${page} / ${pageCount} 页`;
  el(`${prefix}-prev`).disabled = page <= 1;
  el(`${prefix}-next`).disabled = page >= pageCount;
}

function renderAll() {
  if (!state.data) return;
  const mobile = window.matchMedia("(max-width: 760px)").matches;
  state.pageSize.cases = mobile ? 10 : 20;
  state.pageSize.people = mobile ? 15 : 30;
  const cases = state.data.cases.filter(caseMatches);
  const people = state.data.people.filter(personMatches);
  renderStats(cases);
  renderFilterSummary();
  renderCases(cases);
  renderPeople(people);
}

function findPerson(personId) {
  return state.data.people.find((person) => person.id === personId);
}

function personCaseEvents(person) {
  return relatedCases(person)
    .flatMap((item) =>
      (item.persons || [])
        .filter((entry) => entry.id === person.id)
        .map((entry) => ({
          date: item.documentDate,
          level: Number(entry.sanctionLevel),
          result: entry.result,
          caseId: item.id,
          item,
        })),
    )
    .filter((event) => event.date)
    .sort((a, b) => b.date.localeCompare(a.date));
}

function addMonths(dateValue, months) {
  const date = new Date(`${dateValue}T00:00:00`);
  const day = date.getDate();
  date.setDate(1);
  date.setMonth(date.getMonth() + months);
  const daysInMonth = new Date(date.getFullYear(), date.getMonth() + 1, 0).getDate();
  date.setDate(Math.min(day, daysInMonth));
  return date.toISOString().slice(0, 10);
}

function retentionMonths(event) {
  if (event.level === 1) return 1;
  if (event.level === 2) return 3;
  if (event.level === 3) {
    const statement = `${event.result || ""} ${event.item?.decision || ""}`;
    const match = statement.match(/执行期\s*(\d+)\s*个月/);
    return match ? Number(match[1]) : 3;
  }
  return null;
}

function calculateRecommendation(events, proposedLevel, plannedDate) {
  const sorted = [...events]
    .filter((event) => event.date <= plannedDate)
    .sort((a, b) => a.date.localeCompare(b.date));
  const year = plannedDate.slice(0, 4);
  const annual = sorted.filter((event) => event.date.startsWith(year));
  const noticeCount = annual.filter((event) => event.level === 1).length;
  const warningCount = annual.filter((event) => event.level === 2).length;
  const hasDemotion = annual.some((event) => event.level === 3);
  const hasDismissal = annual.some((event) => event.level === 4);
  const latest = sorted.at(-1);
  const steps = [];
  let annualLevel = proposedLevel;
  let annualLabel = LEVEL_LABELS[proposedLevel];
  let retentionLevel = 0;
  let retentionLabel = "";
  let retentionEnd = null;

  if (hasDismissal) {
    return {
      level: 4,
      label: "辞退",
      steps: ["年度内已有辞退记录，按制度不再进入下一次处分推算。"],
      retentionEnd: null,
    };
  }

  if (proposedLevel === 1 && noticeCount + 1 >= 3) {
    annualLevel = 2;
    annualLabel = "书面警告";
    steps.push(`本年度已有${noticeCount}次通报批评，计入本次后达到3次，按第十四条升为书面警告。`);
  } else if (proposedLevel === 2 && warningCount + 1 >= 3) {
    annualLevel = 3;
    annualLabel = "降职（级）、降薪";
    steps.push(`本年度已有${warningCount}次书面警告，计入本次后达到3次，按第十四条升为降职（级）、降薪。`);
  } else if (proposedLevel >= 2 && hasDemotion) {
    annualLevel = 4;
    annualLabel = "辞退";
    steps.push("本年度已有降职（级）、降薪处分，再次受到书面警告及以上处分，按第十四条应辞退。");
  } else {
    steps.push(`本次拟定处分按基础等级认定为${LEVEL_LABELS[proposedLevel]}。`);
  }

  if (latest) {
    const months = retentionMonths(latest);
    retentionEnd = months ? addMonths(latest.date, months) : null;
    const active = retentionEnd && plannedDate <= retentionEnd;
    if (active) {
      if (latest.level === 1) {
        if (proposedLevel === 1) {
          retentionLevel = 2;
          retentionLabel = "书面警告";
          steps.push(`上次通报批评保留期至${retentionEnd}，本次再构成通报批评，按第十五条升为书面警告。`);
        } else if (proposedLevel === 2) {
          retentionLevel = 3;
          retentionLabel = "降职（级）、降薪";
          steps.push(`上次通报批评保留期至${retentionEnd}，本次构成书面警告，按第十五条升为降职（级）、降薪。`);
        }
      } else if (latest.level === 2) {
        if (proposedLevel === 1) {
          retentionLevel = 2;
          retentionLabel = "书面警告，保留期延长1个月";
          steps.push(`上次书面警告保留期至${retentionEnd}，本次构成通报批评，按第十五条延长保留期1个月。`);
        } else if (proposedLevel === 2) {
          retentionLevel = 3;
          retentionLabel = "降职（级）、降薪";
          steps.push(`上次书面警告保留期至${retentionEnd}，本次仍构成书面警告，按第十五条升为降职（级）、降薪。`);
        }
      } else if (latest.level === 3) {
        if (proposedLevel === 1) {
          retentionLevel = 3;
          retentionLabel = "降职（级）、降薪，保留期延长1个月";
          steps.push(`上次降职/降薪保留期至${retentionEnd}，本次构成通报批评，按第十五条延长保留期1个月。`);
        } else if (proposedLevel >= 2) {
          retentionLevel = 4;
          retentionLabel = "辞退";
          steps.push(`上次降职/降薪保留期至${retentionEnd}，本次构成书面警告及以上处分，按第十五条应辞退。`);
        }
      }
    } else if (retentionEnd) {
      steps.push(`上次处分保留期已于${retentionEnd}届满，本次不适用保留期再犯升级。`);
    }
  } else {
    steps.push("未发现同一人在本年度内的处分记录。");
  }

  const finalLevel = Math.max(annualLevel, retentionLevel);
  const label =
    finalLevel === retentionLevel && retentionLabel
      ? retentionLabel
      : annualLabel || LEVEL_LABELS[finalLevel];
  steps.push("如存在主动交代、配合调查、挽回损失，或胁迫、伪造证据、团伙违规等情形，仍需按第十六条、第十七条人工复核。");
  return { level: finalLevel, label, steps, retentionEnd };
}

function openDrawer(content) {
  el("drawer-content").innerHTML = content;
  el("drawer-backdrop").hidden = false;
  el("detail-drawer").classList.add("open");
  el("detail-drawer").setAttribute("aria-hidden", "false");
  document.body.style.overflow = "hidden";
}

function closeDrawer() {
  el("detail-drawer").classList.remove("open");
  el("detail-drawer").setAttribute("aria-hidden", "true");
  el("drawer-backdrop").hidden = true;
  document.body.style.overflow = "";
}

function renderCaseDrawer(caseId) {
  const item = state.casesById.get(caseId);
  if (!item) return;
  const isCross = state.data.kind === "cross_region";
  const people = (item.persons || [])
    .map(
      (person) => `<div class="person-row">
        <div><strong>${escapeHtml(person.name)}</strong><br><small>${escapeHtml(roleDisplay(person))}</small></div>
        <span>${escapeHtml(person.result || "—")}</span>
        <span>${isCross ? `${Number(item.quantityTotal || 0).toLocaleString("zh-CN")}箱` : `${formatMoney(person.fine)} / ${formatMoney(person.compensation)}`}</span>
      </div>`,
    )
    .join("");
  openDrawer(`
    <section class="detail-section">
      <p class="eyebrow">CASE DETAIL</p>
      <h2>${escapeHtml(item.documentName || "处理决定")}</h2>
      <div class="meta-grid">
        <div class="meta-box"><span>公司/区域</span><strong>${escapeHtml(item.company)}</strong></div>
        <div class="meta-box"><span>发文日期</span><strong>${formatDate(item.documentDate)}</strong></div>
        <div class="meta-box"><span>文号</span><strong>${escapeHtml(item.documentNumber || "—")}</strong></div>
      </div>
      <h3 style="margin-top:1.2rem">${isCross ? "窜货信息" : "违规违纪问题"}</h3>
      <p class="detail-copy">${escapeHtml(item.issue || "—")}</p>
      <h3 style="margin-top:1.2rem">${isCross ? "处理/整改情况" : "处理决定"}</h3>
      <p class="detail-copy">${escapeHtml(item.decision || "—")}</p>
      ${item.remark && item.remark !== "/" ? `<h3 style="margin-top:1.2rem">备注</h3><p class="detail-copy">${escapeHtml(item.remark)}</p>` : ""}
      ${
        item.dataWarnings?.length
          ? `<div class="data-warning"><strong>数据校验提示</strong>${item.dataWarnings
              .map((warning) => `<p>${escapeHtml(warning)}</p>`)
              .join("")}</div>`
          : ""
      }
    </section>
    <section class="detail-section">
      <h3>${isCross ? "涉及商户及人员" : "涉及人员"}</h3>
      <div class="person-list">${people || "<p class='muted'>未识别到人员记录</p>"}</div>
    </section>
  `);
}

function personHistoryEvents(person) {
  return relatedCases(person)
    .map((item) => {
      const entries = (item.persons || []).filter((entry) => entry.id === person.id);
      const highest = entries.reduce(
        (current, entry) =>
          !current || Number(entry.sanctionLevel) > Number(current.sanctionLevel)
            ? entry
            : current,
        null,
      );
      return highest ? { item, entry: highest } : null;
    })
    .filter(Boolean)
    .sort((a, b) => (b.item.documentDate || "").localeCompare(a.item.documentDate || ""));
}

function crossScenariosFor(person) {
  const roles = person.roleCategories || [];
  return (state.data.policy?.scenarios || []).filter((scenario) =>
    scenario.roles.some((role) => roles.includes(role)),
  );
}

function defaultCrossScenario(person, scenarios) {
  const roles = person.roleCategories || [];
  const preferred = roles.includes("dealer")
    ? "dealer_sales_policy"
    : roles.includes("store")
      ? "store_sales_policy"
      : roles.includes("salesperson")
        ? "salesperson_dealer"
        : roles.includes("regional_manager")
          ? "manager_dealer"
          : scenarios[0]?.id;
  return scenarios.find((scenario) => scenario.id === preferred) || scenarios[0];
}

function defaultOccurrenceCount(person, history, scenario) {
  if (scenario.kind === "employee") {
    return Math.max(1, history.length + 1);
  }
  if (scenario.kind === "store_liability") {
    const stores = new Set(history.map(({ item }) => item.storeName).filter(Boolean));
    return Math.max(1, stores.size + 1);
  }
  const indexes = history
    .map(({ item }) => Number(item.occurrenceIndex))
    .filter((value) => Number.isFinite(value) && value > 0);
  if (indexes.length) return Math.max(...indexes) + 1;
  const formalCases = history.filter(({ item }) =>
    ["处罚", "规劝"].includes(item.recordKind),
  ).length;
  return Math.max(1, formalCases + 1);
}

function calculateCrossRecommendation(scenario, count, options) {
  const number = Math.max(1, Number(count) || 1);
  if (scenario.kind === "dealer") {
    if (options.serious) {
      return {
        result: "取缔合作",
        detail: "情节严重的不论次数直接取缔经销权，并按规定处理货品。",
      };
    }
    if (options.region === "outside") {
      const rule = scenario.rules[0];
      return {
        result: rule.result,
        detail: `${rule.detail}。现行办法规定：非甘肃、陕西、青海、宁夏地区第一次即按第一档标准处罚。`,
      };
    }
    const rule = scenario.rules[Math.min(number, 4) - 1];
    return { result: rule.result, detail: rule.detail };
  }
  if (scenario.kind === "fee_dealer" || scenario.kind === "fee_store") {
    const rule = scenario.rules[Math.min(number, 4) - 1];
    return { result: rule.result, detail: rule.detail || "" };
  }
  if (scenario.kind === "store") {
    const rule = scenario.rules[Math.min(number, 4) - 1];
    if (number >= 3) {
      return { result: rule.below30, detail: rule.detailBelow };
    }
    return options.openingRate === "high"
      ? { result: rule.atLeast30, detail: rule.detailAtLeast }
      : { result: rule.below30, detail: rule.detailBelow };
  }
  if (scenario.kind === "store_liability") {
    const rule =
      number <= 2
        ? scenario.rules[0]
        : number <= 5
          ? scenario.rules[1]
          : number <= 8
            ? scenario.rules[2]
            : scenario.rules[3];
    return { result: rule.result, detail: rule.detail };
  }
  if (number > 5) {
    return {
      result: "按《员工违规违纪管理办法》继续处理",
      detail: "达到第五次后再发生倒窜货，按《员工违规违纪管理办法》第十四条、第十五条累计升级和保留期规则执行。",
    };
  }
  const rule = scenario.rules[number - 1];
  return { result: rule.result, detail: rule.detail || "" };
}

function crossCalculatorSection(person, history) {
  const scenarios = crossScenariosFor(person);
  if (!scenarios.length) return "";
  const scenario = defaultCrossScenario(person, scenarios);
  const calculationUnits = Object.keys(person.businessUnitCounts || {});
  const defaultUnit = calculationUnits[0] || "";
  const unitHistory = defaultUnit
    ? history.filter(({ item }) => item.calculationUnit === defaultUnit)
    : history;
  const count = defaultOccurrenceCount(person, unitHistory, scenario);
  return `<section class="detail-section" id="cross-calculator">
    <p class="eyebrow">RULE CALCULATOR</p>
    <h3>下一次处罚推算</h3>
    <p class="rule-note">依据《倒窜货管理办法》（金徽酒股份〔2026〕196号）。累计次数仍需结合处罚、规劝及整改记录和现行认定口径确认。</p>
    <div class="calculator-grid">
      <label>适用场景
        <select id="cross-scenario">
          ${scenarios
            .map((item) => `<option value="${escapeHtml(item.id)}" ${item.id === scenario.id ? "selected" : ""}>${escapeHtml(item.label)}</option>`)
            .join("")}
        </select>
      </label>
      <label>事业部/产品线
        <select id="cross-calculation-unit">
          ${calculationUnits
            .map((unit) => `<option value="${escapeHtml(unit)}">${escapeHtml(unit)}</option>`)
            .join("")}
        </select>
      </label>
      <label>本次为第几次
        <input id="cross-count" type="number" min="1" max="99" value="${count}" />
      </label>
    </div>
    <div id="cross-store-rate-field" class="calculator-grid" hidden>
      <label>异地开瓶率
        <select id="cross-store-rate">
          <option value="low">低于 30%</option>
          <option value="high">达到或超过 30%</option>
        </select>
      </label>
    </div>
    <div id="cross-dealer-region-field" class="calculator-grid" hidden>
      <label>执行地区
        <select id="cross-dealer-region">
          <option value="core">甘肃、陕西、青海、宁夏</option>
          <option value="outside">其他销售公司/地区（仅首次标准）</option>
        </select>
      </label>
      <label class="checkbox-label">
        <span>情节严重</span>
        <input id="cross-serious" type="checkbox" />
      </label>
    </div>
    <div id="cross-recommendation-box"></div>
    <ul id="cross-scenario-notes" class="rule-steps"></ul>
  </section>`;
}

function bindCrossCalculator(person, history) {
  const scenarioSelect = el("cross-scenario");
  if (!scenarioSelect) return;
  const scenarios = crossScenariosFor(person);
  const update = (resetCount = false) => {
    const scenario = scenarios.find((item) => item.id === scenarioSelect.value) || scenarios[0];
    const calculationUnit = el("cross-calculation-unit")?.value || "";
    const unitHistory = calculationUnit
      ? history.filter(({ item }) => item.calculationUnit === calculationUnit)
      : history;
    if (resetCount) {
      el("cross-count").value = defaultOccurrenceCount(person, unitHistory, scenario);
    }
    el("cross-store-rate-field").hidden = scenario.kind !== "store";
    el("cross-dealer-region-field").hidden = scenario.kind !== "dealer";
    el("cross-scenario-notes").innerHTML = (scenario.notes || [])
      .map((note) => `<li>${escapeHtml(note)}</li>`)
      .join("");
    const recommendation = calculateCrossRecommendation(
      scenario,
      el("cross-count").value,
      {
        openingRate: el("cross-store-rate").value,
        region: el("cross-dealer-region").value,
        serious: el("cross-serious").checked,
      },
    );
    el("cross-recommendation-box").innerHTML = `<div class="recommendation">
      <span class="eyebrow">制度建议</span>
      <strong>${escapeHtml(recommendation.result)}</strong>
      ${recommendation.detail ? `<p>${escapeHtml(recommendation.detail)}</p>` : ""}
      <p>最终处理仍需结合货值、相关市场地区、异地开瓶率、情节轻重和审批权限确认。</p>
    </div>`;
  };
  scenarioSelect.addEventListener("change", () => update(true));
  ["cross-count", "cross-calculation-unit", "cross-store-rate", "cross-dealer-region", "cross-serious"].forEach((id) => {
    el(id).addEventListener("input", () => update(false));
    el(id).addEventListener("change", () => update(id === "cross-calculation-unit"));
  });
  update(false);
}

function localDateString() {
  const now = new Date();
  const year = now.getFullYear();
  const month = String(now.getMonth() + 1).padStart(2, "0");
  const day = String(now.getDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
}

function normalizedRegion(value) {
  return String(value || "").replace(/\s+/g, "");
}

function assessmentPeople() {
  const role = el("assessment-role").value;
  return (state.data?.people || []).filter((person) =>
    personMatchesRole({ ...person, roleCategory: null }, role),
  );
}

function renderAssessmentOptions() {
  if (!state.data || state.data.kind !== "cross_region") return;
  const role = el("assessment-role").value;
  const people = assessmentPeople();
  const options = [];
  for (const person of people) {
    options.push(`<option value="${escapeHtml(person.name)}">${escapeHtml(pluralRoleDisplay(person))}</option>`);
    if (role === "dealer") {
      for (const alias of person.aliases || []) {
        if (alias !== person.name) {
          options.push(`<option value="${escapeHtml(alias)}" label="${escapeHtml(person.name)} · 历史商号"></option>`);
        }
      }
      for (const owner of person.ownerNames || []) {
        options.push(`<option value="${escapeHtml(owner)}" label="${escapeHtml(person.name)} · 负责人"></option>`);
      }
    }
  }
  el("assessment-entity-options").innerHTML = options.join("");
  populateAssessmentUnits();
}

function findAssessmentPerson() {
  const role = el("assessment-role").value;
  const query = compactMerchantName(el("assessment-entity").value);
  if (!query) return null;
  return assessmentPeople().find((person) => {
    const terms = [
      person.name,
      ...(person.aliases || []),
      ...(person.ownerNames || []),
    ];
    return terms.some((term) => compactMerchantName(term) === query);
  });
}

function compactMerchantName(value) {
  return String(value || "").replace(/\s+/g, "");
}

function populateAssessmentUnits() {
  const person = findAssessmentPerson();
  const units = person ? Object.keys(person.businessUnitCounts || {}) : [];
  el("assessment-unit").innerHTML = units
    .map((unit) => `<option value="${escapeHtml(unit)}">${escapeHtml(unit)}</option>`)
    .join("");
  if (person && el("assessment-entity").value !== person.name) {
    el("assessment-entity").value = person.name;
  }
}

function runAssessment() {
  const person = findAssessmentPerson();
  const unit = el("assessment-unit").value;
  const quantity = Number(el("assessment-quantity").value);
  const targetRegion = normalizedRegion(el("assessment-target-region").value);
  const plannedDate = el("assessment-date").value || localDateString();
  const result = el("assessment-result");
  const priorList = el("assessment-prior-list");

  if (!person || !unit || !targetRegion || !(quantity > 0)) {
    result.innerHTML = `<div class="assessment-placeholder"><strong>信息不完整</strong><span>请确认对象、事业部/产品线、数量和本次被窜货区域。</span></div>`;
    priorList.innerHTML = "";
    return;
  }

  const year = plannedDate.slice(0, 4);
  const prior = relatedCases(person)
    .filter(
      (item) =>
        item.calculationUnit === unit &&
        (item.documentDate || "").startsWith(year) &&
        (item.documentDate || "") <= plannedDate,
    )
    .sort((a, b) => (b.documentDate || "").localeCompare(a.documentDate || ""));
  const priorQuantity = prior.reduce(
    (sum, item) => sum + Number(item.quantityTotal || 0),
    0,
  );
  const totalQuantity = priorQuantity + quantity;
  const totalOccurrences = prior.length + 1;
  const regions = new Set(
    prior.map((item) => normalizedRegion(item.targetRegion)).filter(Boolean),
  );
  regions.add(targetRegion);
  const sameRegionPriorQuantity = prior
    .filter((item) => normalizedRegion(item.targetRegion) === targetRegion)
    .reduce((sum, item) => sum + Number(item.quantityTotal || 0), 0);
  const sameRegionQuantity = sameRegionPriorQuantity + quantity;

  const singleRegionThreshold = sameRegionQuantity >= 5;
  const crossRegionThreshold =
    regions.size >= 2 && (totalOccurrences >= 3 || totalQuantity >= 5);
  const shouldPenalize = singleRegionThreshold || crossRegionThreshold;
  const reasons = [];
  if (singleRegionThreshold) {
    reasons.push(
      `本年度同一被窜货区域“${targetRegion}”累计${sameRegionQuantity}箱，已达到同一区域累计5箱的处罚认定标准。`,
    );
  } else {
    reasons.push(
      `本年度同一被窜货区域“${targetRegion}”累计${sameRegionQuantity}箱，尚未达到同一区域累计5箱的标准。`,
    );
  }
  if (regions.size >= 2) {
    reasons.push(
      `本年度涉及${regions.size}个不同被窜货区域，累计${totalOccurrences}次、${totalQuantity}箱。`,
    );
    if (totalOccurrences >= 3) {
      reasons.push(`不同区域累计次数${totalOccurrences}次，已达到3次标准。`);
    }
    if (totalQuantity >= 5) {
      reasons.push(`不同区域累计数量${totalQuantity}箱，已达到5箱标准。`);
    }
  }
  if (!shouldPenalize) {
    reasons.push("同一区域累计未达到5箱，且不同区域累计次数和累计数量均未达到处罚标准，本次按整改处理。");
  }

  result.innerHTML = `
    <div class="assessment-summary">
      <div class="meta-box"><span>认定对象</span><strong>${escapeHtml(person.name)}</strong></div>
      <div class="meta-box"><span>事业部/产品线</span><strong>${escapeHtml(unit)}</strong></div>
      <div class="meta-box"><span>本年度原有记录</span><strong>${prior.length}次 / ${priorQuantity.toLocaleString("zh-CN")}箱</strong></div>
      <div class="meta-box"><span>计入本次后</span><strong>${totalOccurrences}次 / ${totalQuantity.toLocaleString("zh-CN")}箱</strong></div>
      <div class="meta-box"><span>本区域年度累计</span><strong>${sameRegionQuantity.toLocaleString("zh-CN")}箱</strong></div>
      <div class="meta-box"><span>涉及被窜货区域</span><strong>${regions.size}个</strong></div>
      <div class="meta-box"><span>本次查收</span><strong>${quantity.toLocaleString("zh-CN")}箱</strong></div>
    </div>
    <div class="assessment-decision ${shouldPenalize ? "penalty" : ""}">
      <span class="eyebrow">认定结论</span>
      <strong>${shouldPenalize ? "认定违规，按处罚文件处理" : "未达处罚标准，按整改处理"}</strong>
      <ol class="rule-steps">${reasons.map((reason) => `<li>${escapeHtml(reason)}</li>`).join("")}</ol>
    </div>
    <div class="assessment-equation">
      原有 ${prior.length} 次 / ${priorQuantity.toLocaleString("zh-CN")}箱 ＋ 本次 ${quantity.toLocaleString("zh-CN")}箱 ＝ 本年度累计 ${totalOccurrences} 次 / ${totalQuantity.toLocaleString("zh-CN")}箱
    </div>
    <p class="rule-note">累计口径：同一对象＋同一事业部/产品线＋同一年度。以上包含底表已记录的处罚、整改、规劝记录；如历史记录属于免责不计数，需人工剔除后再认定。</p>
  `;
  priorList.innerHTML = prior.length
    ? `<h3>本年度原有记录</h3>${prior
        .map(
          (item) => `<button class="prior-item" type="button" data-case-id="${escapeHtml(item.id)}">
            <strong>${formatDate(item.documentDate)}</strong>
            <span>${escapeHtml(item.recordKind)}</span>
            <span>${escapeHtml(item.targetRegion || "目标区域未注明")} · ${Number(item.quantityTotal || 0).toLocaleString("zh-CN")}箱</span>
            <span>${escapeHtml(item.documentNumber || "")}</span>
          </button>`,
        )
        .join("")}`
    : "";
}

function renderPersonDrawer(personId) {
  const person = findPerson(personId);
  if (!person) return;
  const isCross = state.data.kind === "cross_region";
  const history = personHistoryEvents(person);
  const related = relatedCases(person);
  const today = new Date().toISOString().slice(0, 10);
  const timeline = history
    .map(
      ({ item, entry }) => `<div class="timeline-item">
        <strong>${escapeHtml(item.company)} · ${formatDate(item.documentDate)}</strong>
        <span>${escapeHtml(item.documentNumber || "文号未识别")}</span>
        <p>${escapeHtml(item.issue || "—")}</p>
        <div class="card-meta">${
          isCross
            ? `${caseBadge(item)}<span class="person-chip">${escapeHtml(item.businessUnit || item.calculationUnit)}</span><span class="person-chip">${Number(item.quantityTotal || 0).toLocaleString("zh-CN")}箱</span>`
            : `${sanctionBadge(entry.sanctionLevel)}<span class="person-chip">罚款 ${formatMoney(entry.fine)}</span><span class="person-chip">退赔 ${formatMoney(entry.compensation)}</span>`
        }</div>
      </div>`,
    )
    .join("");
  if (isCross) {
    const kinds = [...new Set(related.map((item) => item.recordKind))];
    const quantity = related.reduce(
      (sum, item) => sum + Number(item.quantityTotal || 0),
      0,
    );
    const companies = [...new Set(related.map((item) => item.company))];
    const unitSummary = Object.entries(person.businessUnitCounts || {})
      .map(([unit, count]) => `${unit} ${count}次`)
      .join("；");
    const aliasText = (person.aliases || []).join("、");
    const ownerText = (person.ownerNames || []).join("、");
    openDrawer(`
      <section class="detail-section">
        <p class="eyebrow">OBJECT PROFILE</p>
        <h2>${escapeHtml(person.name)}</h2>
        <div class="meta-grid">
          <div class="meta-box"><span>身份</span><strong>${escapeHtml(pluralRoleDisplay(person))}</strong></div>
          <div class="meta-box"><span>记录数</span><strong>${person.caseCount}次</strong></div>
          <div class="meta-box"><span>处理类型</span><strong>${escapeHtml(kinds.join(" / ") || "—")}</strong></div>
          <div class="meta-box"><span>关联窜货数量</span><strong>${quantity.toLocaleString("zh-CN")}箱</strong></div>
          <div class="meta-box"><span>事业部累计</span><strong>${escapeHtml(unitSummary || "—")}</strong></div>
          <div class="meta-box"><span>累计口径</span><strong>事业部/产品线分别计算</strong></div>
        </div>
        ${aliasText || ownerText ? `<div class="card-meta">${aliasText ? `<span class="person-chip">历史商号：${escapeHtml(aliasText)}</span>` : ""}${ownerText ? `<span class="person-chip">负责人：${escapeHtml(ownerText)}</span>` : ""}</div>` : ""}
      </section>
      <section class="detail-section">
        <h3>处理记录</h3>
        <div class="timeline">${timeline || "<p class='muted'>暂无记录</p>"}</div>
      </section>
      ${crossCalculatorSection(person, history)}
    `);
    bindCrossCalculator(person, history);
    return;
  }
  openDrawer(`
    <section class="detail-section">
      <p class="eyebrow">PERSON PROFILE</p>
      <h2>${escapeHtml(person.name)}</h2>
      <div class="meta-grid">
        <div class="meta-box"><span>身份</span><strong>${escapeHtml(pluralRoleDisplay(person))}</strong></div>
        <div class="meta-box"><span>记录数</span><strong>${person.caseCount}次</strong></div>
        <div class="meta-box"><span>最高处分</span><strong>${LEVEL_LABELS[person.highestSanctionLevel] || "无"}</strong></div>
        <div class="meta-box"><span>罚款合计</span><strong>${formatMoney(person.fine)}</strong></div>
        <div class="meta-box"><span>退赔合计</span><strong>${formatMoney(person.compensation)}</strong></div>
        <div class="meta-box"><span>规则提示</span><strong>${person.caseCount > 1 ? "需核对累计升级" : "单次记录"}</strong></div>
      </div>
    </section>
    <section class="detail-section">
      <h3>处分记录</h3>
      <div class="timeline">${timeline || "<p class='muted'>暂无记录</p>"}</div>
    </section>
    <section class="detail-section">
      <p class="eyebrow">RULE CALCULATOR</p>
      <h3>下一次处分推算</h3>
      <p class="rule-note">适用于员工处分累计升级和处分保留期再犯。最终处分仍需结合证据、从重/减轻情形和审批权限确认。</p>
      <div class="calculator-grid">
        <label>本次拟定处分
          <select id="proposed-sanction">
            <option value="1">通报批评</option>
            <option value="2">书面警告</option>
            <option value="3">降职（级）、降薪</option>
            <option value="4">辞退</option>
          </select>
        </label>
        <label>拟处理日期
          <input id="planned-date" type="date" value="${today}" />
        </label>
      </div>
      <div id="recommendation-box"></div>
    </section>
  `);
  const update = () => {
    const proposedLevel = Number(el("proposed-sanction").value);
    const plannedDate = el("planned-date").value || today;
    const result = calculateRecommendation(personCaseEvents(person), proposedLevel, plannedDate);
    el("recommendation-box").innerHTML = `<div class="recommendation">
      <span class="eyebrow">建议最终处理</span>
      <strong>${escapeHtml(result.label)}</strong>
      <p>${result.retentionEnd ? `上次处分保留期推算至：${formatDate(result.retentionEnd)}（降职/降薪如写明执行期，以写明期限为准）` : "本次未触发保留期升级。"}</p>
      <ol class="rule-steps">${result.steps.map((step) => `<li>${escapeHtml(step)}</li>`).join("")}</ol>
    </div>`;
  };
  el("proposed-sanction").addEventListener("change", update);
  el("planned-date").addEventListener("change", update);
  update();
}

function switchView(view) {
  state.view = view;
  document.querySelectorAll(".nav-button").forEach((button) => {
    button.classList.toggle("active", button.dataset.view === view);
  });
  el("cases-view").hidden = view !== "cases";
  el("people-view").hidden = view !== "people";
  el("assessment-view").hidden = view !== "assessment";
}

function bindEvents() {
  el("login-form").addEventListener("submit", async (event) => {
    event.preventDefault();
    const button = el("login-button");
    const error = el("login-error");
    const password = el("password").value;
    button.disabled = true;
    button.textContent = "正在解密…";
    error.hidden = true;
    try {
      state.datasets = await login(password);
      el("login-view").hidden = true;
      el("app-view").hidden = false;
      el("password").value = "";
      activateLedger("violation");
      history.replaceState(null, "", "#ledger");
    } catch (loginError) {
      console.error(loginError);
      error.textContent = "密码不正确，或台账数据损坏。";
      error.hidden = false;
    } finally {
      button.disabled = false;
      button.textContent = "进入看板";
    }
  });

  el("toggle-password").addEventListener("click", () => {
    const input = el("password");
    const showing = input.type === "text";
    input.type = showing ? "password" : "text";
    el("toggle-password").textContent = showing ? "显示" : "隐藏";
  });

  el("logout-button").addEventListener("click", () => {
    state.datasets = null;
    state.data = null;
    el("app-view").hidden = true;
    el("login-view").hidden = false;
    el("password").focus();
  });

  el("ledger-switcher").addEventListener("change", (event) => {
    activateLedger(event.target.value);
    switchView("cases");
  });

  el("assessment-role").addEventListener("change", () => {
    el("assessment-entity").value = "";
    el("assessment-unit").innerHTML = "";
    el("assessment-prior-list").innerHTML = "";
    el("assessment-result").innerHTML =
      '<div class="assessment-placeholder"><strong>填写本次查收情况</strong><span>系统将汇总同一对象、同一事业部/产品线的本年度历史记录。</span></div>';
    renderAssessmentOptions();
  });
  el("assessment-entity").addEventListener("input", populateAssessmentUnits);
  el("assessment-entity").addEventListener("change", populateAssessmentUnits);
  el("assessment-form").addEventListener("submit", (event) => {
    event.preventDefault();
    runAssessment();
  });

  document.querySelectorAll(".nav-button").forEach((button) => {
    button.addEventListener("click", () => switchView(button.dataset.view));
  });

  const filterBindings = [
    ["company-filter", "company"],
    ["role-filter", "role"],
    ["person-filter", "person"],
    ["sanction-filter", "sanction"],
    ["search-filter", "query"],
  ];
  filterBindings.forEach(([id, key]) => {
    const input = el(id);
    const applyFilter = () => {
      state.filters[key] = input.value.trim();
      if (key === "role") syncPersonOptionsToRole();
      state.pages.cases = 1;
      state.pages.people = 1;
      if (state.data.kind === "cross_region") renderHierarchyTabs();
      renderAll();
    };
    input.addEventListener("input", applyFilter);
    input.addEventListener("change", () => {
      if (state.filters[key] === input.value.trim()) return;
      applyFilter();
    });
  });

  el("clear-filters").addEventListener("click", () => {
    Object.keys(state.filters).forEach((key) => {
      state.filters[key] = "";
    });
    filterBindings.forEach(([id]) => {
      el(id).value = "";
    });
    state.pages.cases = 1;
    state.pages.people = 1;
    renderPersonOptions();
    if (state.data.kind === "cross_region") renderHierarchyTabs();
    renderAll();
  });

  [
    ["case", "cases"],
    ["people", "people"],
  ].forEach(([idPrefix, stateKey]) => {
    el(`${idPrefix}-prev`).addEventListener("click", () => {
      state.pages[stateKey] = Math.max(1, state.pages[stateKey] - 1);
      renderAll();
    });
    el(`${idPrefix}-next`).addEventListener("click", () => {
      state.pages[stateKey] += 1;
      renderAll();
    });
  });

  document.addEventListener("click", (event) => {
    const specialTab = event.target.closest("[data-special-type-tab]");
    if (specialTab) {
      state.filters.specialType = specialTab.dataset.specialTypeTab || "";
      state.pages.cases = 1;
      state.pages.people = 1;
      renderHierarchyTabs();
      renderAll();
      return;
    }
    const companyTab = event.target.closest("[data-company-tab]");
    if (companyTab) {
      state.filters.company = companyTab.dataset.companyTab || "";
      state.filters.businessUnit = "";
      el("company-filter").value = state.filters.company;
      state.pages.cases = 1;
      state.pages.people = 1;
      renderHierarchyTabs();
      renderAll();
      return;
    }
    const unitTab = event.target.closest("[data-business-unit-tab]");
    if (unitTab) {
      state.filters.businessUnit = unitTab.dataset.businessUnitTab || "";
      state.pages.cases = 1;
      state.pages.people = 1;
      renderHierarchyTabs();
      renderAll();
      return;
    }
    const kindTab = event.target.closest("[data-kind-tab]");
    if (kindTab) {
      state.filters.sanction = kindTab.dataset.kindTab || "";
      el("sanction-filter").value = state.filters.sanction;
      state.pages.cases = 1;
      state.pages.people = 1;
      renderHierarchyTabs();
      renderAll();
      return;
    }
    const caseTarget = event.target.closest("[data-case-id]");
    if (caseTarget) {
      renderCaseDrawer(caseTarget.dataset.caseId);
      return;
    }
    const personTarget = event.target.closest("[data-person-id]");
    if (personTarget) {
      renderPersonDrawer(personTarget.dataset.personId);
    }
  });

  el("drawer-close").addEventListener("click", closeDrawer);
  el("drawer-backdrop").addEventListener("click", closeDrawer);
  document.addEventListener("keydown", (event) => {
    if (event.key === "Escape") closeDrawer();
  });

  window.addEventListener("beforeinstallprompt", (event) => {
    event.preventDefault();
    state.installPrompt = event;
    el("install-button").hidden = false;
  });
  el("install-button").addEventListener("click", async () => {
    if (!state.installPrompt) return;
    await state.installPrompt.prompt();
    state.installPrompt = null;
    el("install-button").hidden = true;
  });
}

if ("serviceWorker" in navigator && location.protocol.startsWith("http")) {
  window.addEventListener("load", () => {
    navigator.serviceWorker.register("./service-worker.js").catch((error) => {
      console.warn("Service worker registration failed", error);
    });
  });
}

bindEvents();
