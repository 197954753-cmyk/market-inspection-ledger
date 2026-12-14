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
  data: null,
  casesById: new Map(),
  view: "cases",
  installPrompt: null,
  pages: { cases: 1, people: 1 },
  pageSize: { cases: 20, people: 30 },
  filters: {
    company: "",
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

async function login(password) {
  const response = await fetch("./data.enc", { cache: "no-store" });
  if (!response.ok) throw new Error("台账数据加载失败");
  const envelope = await response.json();
  return decryptEnvelope(envelope, password);
}

function hydrate() {
  state.casesById = new Map(state.data.cases.map((item) => [item.id, item]));
  const companies = state.data.companies || [];
  el("company-filter").innerHTML =
    '<option value="">全部公司</option>' +
    companies
      .map((company) => `<option value="${escapeHtml(company)}">${escapeHtml(company)}</option>`)
      .join("");
  el("person-options").innerHTML = (state.data.people || [])
    .map((person) => `<option value="${escapeHtml(person.name)}"></option>`)
    .join("");
  el("source-period").textContent = `${state.data.sourceYear}年度台账`;
  el("last-updated").textContent = `数据更新：${formatDateTime(state.data.generatedAt)} · 来源：${state.data.sourceFile}`;
  renderAll();
}

function activeFilters() {
  return Object.entries(state.filters).filter(([, value]) => value !== "");
}

function personMatchesRole(person, role) {
  if (!role) return true;
  if (role === "regional_manager") return person.isRegionalManager;
  return person.roleCategory === role || (person.roleCategories || []).includes(role);
}

function caseMatches(item) {
  const { company, role, person, sanction, query } = state.filters;
  if (company && item.company !== company) return false;
  if (query) {
    const haystack = `${item.searchText || ""} ${item.documentName || ""} ${item.documentNumber || ""}`.toLowerCase();
    if (!haystack.includes(query.toLowerCase())) return false;
  }
  if (person) {
    const needle = person.toLowerCase();
    if (!(item.persons || []).some((p) => p.name.toLowerCase().includes(needle))) return false;
  }
  if (role && !(item.persons || []).some((p) => personMatchesRole(p, role))) return false;
  if (sanction && !(item.persons || []).some((p) => Number(p.sanctionLevel) === Number(sanction))) {
    return false;
  }
  return true;
}

function relatedCases(person) {
  return (person.caseIds || []).map((id) => state.casesById.get(id)).filter(Boolean);
}

function personMatches(person) {
  const { company, role, person: personQuery, sanction, query } = state.filters;
  if (personQuery && !person.name.toLowerCase().includes(personQuery.toLowerCase())) return false;
  if (role && !personMatchesRole({ ...person, roleCategory: null }, role)) return false;
  const cases = relatedCases(person);
  if (company && !cases.some((item) => item.company === company)) return false;
  if (sanction) {
    const levels = cases.flatMap((item) =>
      (item.persons || []).filter((p) => p.id === person.id).map((p) => Number(p.sanctionLevel)),
    );
    if (!levels.includes(Number(sanction))) return false;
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
  if (state.filters.role) labels.push(`身份：${roleLabel(state.filters.role)}`);
  if (state.filters.person) labels.push(`被处理人：${state.filters.person}`);
  if (state.filters.sanction) labels.push(`处分：${LEVEL_LABELS[state.filters.sanction]}`);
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
      const people = item.persons || [];
      const topLevel = Math.max(...people.map((p) => Number(p.sanctionLevel || 0)), -1);
      return `<tr data-case-id="${escapeHtml(item.id)}">
        <td>${formatDate(item.documentDate)}</td>
        <td>${escapeHtml(item.company)}<br><small>${escapeHtml(item.sourceSheet)}</small></td>
        <td>${escapeHtml(item.documentNumber || "—")}</td>
        <td><span class="case-issue">${escapeHtml(item.issue || "—")}</span></td>
        <td><div class="person-chips">${people
          .slice(0, 4)
          .map((person) => `<span class="person-chip">${escapeHtml(person.name)}</span>`)
          .join("")}${people.length > 4 ? `<span class="person-chip">+${people.length - 4}</span>` : ""}</div></td>
        <td>${topLevel >= 0 ? sanctionBadge(topLevel) : sanctionBadge(-1)}</td>
        <td><span class="${item.fineTotal || item.compensationTotal ? "money-positive" : "money-zero"}">${formatMoney(item.fineTotal)} / ${formatMoney(item.compensationTotal)}</span></td>
      </tr>`;
    })
    .join("");
  el("case-card-list").innerHTML = visibleCases
    .map((item) => {
      const people = (item.persons || []).slice(0, 4).map((person) => person.name).join("、");
      return `<button class="case-card" data-case-id="${escapeHtml(item.id)}">
        <header><h3>${escapeHtml(item.company)} · ${formatDate(item.documentDate)}</h3>${sanctionBadge(
          Math.max(...(item.persons || []).map((p) => Number(p.sanctionLevel || 0)), 0),
        )}</header>
        <p>${escapeHtml(item.issue || "—")}</p>
        <div class="card-meta"><span class="person-chip">${escapeHtml(people || "—")}</span><span class="person-chip">${escapeHtml(item.documentNumber || "文号未识别")}</span></div>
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
      const flag = person.caseCount > 1 ? `${person.caseCount}次记录，需关注累计升级` : "单次记录";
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
    .map(
      (person) => `<button class="person-card" data-person-id="${escapeHtml(person.id)}">
        <header><div><p class="eyebrow">${escapeHtml(pluralRoleDisplay(person))}</p><h3>${escapeHtml(person.name)}</h3></div>${sanctionBadge(person.highestSanctionLevel || 0)}</header>
        <p>记录 ${person.caseCount} 次 · 罚款 ${formatMoney(person.fine)} · 退赔 ${formatMoney(person.compensation)}</p>
        <div class="card-meta"><span class="rule-flag">${person.caseCount > 1 ? "需关注累计升级" : "单次记录"}</span></div>
      </button>`,
    )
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
  const people = (item.persons || [])
    .map(
      (person) => `<div class="person-row">
        <div><strong>${escapeHtml(person.name)}</strong><br><small>${escapeHtml(roleDisplay(person))}</small></div>
        <span>${escapeHtml(person.result || "—")}</span>
        <span>${formatMoney(person.fine)} / ${formatMoney(person.compensation)}</span>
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
      <h3 style="margin-top:1.2rem">违规违纪问题</h3>
      <p class="detail-copy">${escapeHtml(item.issue || "—")}</p>
      <h3 style="margin-top:1.2rem">处理决定</h3>
      <p class="detail-copy">${escapeHtml(item.decision || "—")}</p>
      ${item.remark ? `<h3 style="margin-top:1.2rem">备注</h3><p class="detail-copy">${escapeHtml(item.remark)}</p>` : ""}
      ${
        item.dataWarnings?.length
          ? `<div class="data-warning"><strong>数据校验提示</strong>${item.dataWarnings
              .map((warning) => `<p>${escapeHtml(warning)}</p>`)
              .join("")}</div>`
          : ""
      }
    </section>
    <section class="detail-section">
      <h3>涉及人员</h3>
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

function renderPersonDrawer(personId) {
  const person = findPerson(personId);
  if (!person) return;
  const history = personHistoryEvents(person);
  const today = new Date().toISOString().slice(0, 10);
  const timeline = history
    .map(
      ({ item, entry }) => `<div class="timeline-item">
        <strong>${escapeHtml(item.company)} · ${formatDate(item.documentDate)}</strong>
        <span>${escapeHtml(item.documentNumber || "文号未识别")}</span>
        <p>${escapeHtml(item.issue || "—")}</p>
        <div class="card-meta">${sanctionBadge(entry.sanctionLevel)}<span class="person-chip">罚款 ${formatMoney(entry.fine)}</span><span class="person-chip">退赔 ${formatMoney(entry.compensation)}</span></div>
      </div>`,
    )
    .join("");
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
      state.data = await login(password);
      el("login-view").hidden = true;
      el("app-view").hidden = false;
      el("password").value = "";
      hydrate();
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
    state.data = null;
    el("app-view").hidden = true;
    el("login-view").hidden = false;
    el("password").focus();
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
    input.addEventListener("input", () => {
      state.filters[key] = input.value.trim();
      state.pages.cases = 1;
      state.pages.people = 1;
      renderAll();
    });
    input.addEventListener("change", () => {
      state.filters[key] = input.value.trim();
      state.pages.cases = 1;
      state.pages.people = 1;
      renderAll();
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
