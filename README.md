# 市场督察部工作台账

## 当前能力

- 密码登录后解密台账数据。
- 按公司、事业部、专项类型、人员类型、被处理人、处理类型和关键词筛选。
- 案件台账与人员累计两种视图。
- 同一人员多次处理记录汇总。
- 经销商旧商号、负责人与当前商号统一归并检索，历史记录保留原登记商号。
- 倒窜货累计认定：按同一对象、同一事业部/产品线和自然年度核算，自动判断第七条“同一区域累计5箱”或“不同区域累计3次/5箱”标准。
- 根据《员工违规违纪管理办法（试行）》第十四条、第十五条推算下一次处分。
- 根据《倒窜货管理办法》推算经销商、签约门店、业务员和大区经理的下一次处理。
- 电脑和手机自适应，支持安装为桌面/主屏幕应用。
- 台账明文不进入 Git，仅提交 AES-GCM 加密数据。

## 更新台账

```bash
export DASHBOARD_PASSWORD="$(sed -n 's/^DASHBOARD_PASSWORD=//p' .env.local)"
python3 -m venv .venv
.venv/bin/pip install -r requirements.txt
DASHBOARD_PASSWORD="$DASHBOARD_PASSWORD" \
  .venv/bin/python scripts/build_data.py \
  "/path/to/2026年违规违纪台账.xlsx"
git add public/data.enc
git commit -m "Update inspection ledger"
git push
```

前端会优先从网络加载最新的 `public/data.enc`，GitHub Pages 完成部署后自动更新。

### 更新倒窜货台账

```bash
DASHBOARD_PASSWORD="$DASHBOARD_PASSWORD" \
  .venv/bin/python scripts/build_cross_region_data.py \
  "/path/to/2026年倒窜货台账.xlsx"
```

输出文件为 `public/data-cross.enc`。看板按“公司 → 事业部（仅省内、西安）→ 处理类型”组织，并提供处罚、整改、规劝三个类型。

倒窜货数据生成后执行全量审计：

```bash
.venv/bin/python scripts/build_cross_region_data.py \
  "/path/to/2026年倒窜货台账.xlsx" \
  --output /tmp/data-cross.enc \
  --plain-output /tmp/data-cross.json
.venv/bin/python scripts/audit_cross_region_data.py \
  "/path/to/2026年倒窜货台账.xlsx" \
  /tmp/data-cross.json
```

## 安全说明

- 工作簿、明文 JSON、密码文件均被 `.gitignore` 排除。
- 网页源码公开，但台账数据使用 PBKDF2-SHA256 派生密钥和 AES-256-GCM 加密。
- 所有访问者共用当前密码；需要分账号、审计下载记录或单独撤销某一人权限时，应升级为后端账号系统。
- 处分推算只作为制度辅助，最终处理仍需结合证据、从重/减轻情形和审批权限人工确认。

## 长期框架约定

- 线上链接保持不变：https://197954753-cmyk.github.io/market-inspection-ledger/
- 后续在同一个站点增加“台账类型”和“年度”切换，不新建另一条链接。
- 首批台账类型：违规违纪处理台账、倒窜货处理台账。
- 2026 年数据永久保留，不因新增 2027 年数据而覆盖。
- 2027 年建立独立数据区间，从空台账开始记录；处分累计升级和保留期再犯按自然年度重新计算。
- 每份新处理文件按文号或稳定案件标识去重；已存在则更新，不重复新增。

## 倒窜货规则

- 依据《倒窜货管理办法》（金徽酒股份〔2026〕196号）。
- 经销商商号与负责人统一关联；同一公司、同一事业部/产品线内，同负责人的新旧商号合并，历史商号仍可正向、反向检索。
- 省内销售公司事业部为星级、柔和、年份；西安销售公司为能量、金奖；银川、青海及其他公司只按公司一级筛选，内部累计仍按产品线分开。
- 窜货门店为 `/` 时按经销商自销倒窜货处理，不生成门店对象。
- 门店栏填写“赠送”“赠酒”“品鉴”等名称时识别为用户工程费用酒倒窜货，不再作为门店对象。
- 支持经销商、签约门店、业务员、大区经理等对象的累计处罚推算。
- 覆盖经销商倒窜货、签约门店倒窜货、门店窜货对经销商连带责任、员工管理失职，以及用户工程/BC 联动费用支持类倒窜货。
- 门店规则支持异地开瓶率低于30%/达到30%以上两种分支。
- 计算结果为制度辅助，最终处罚仍需结合货值、执行地区、情节和审批权限确认。
