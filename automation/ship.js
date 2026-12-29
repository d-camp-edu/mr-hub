// 브로셔 신청(Firestore) → 탑스탠다드 사이트 택배 발송 → 출고 시 완료 반영
// GitHub Actions에서 주기적으로 실행된다 (.github/workflows/brochure-shipping.yml)
import { mkdirSync } from "node:fs";
import admin from "firebase-admin";
import { chromium } from "playwright";

const SITE = "http://erp.topstandard.co.kr";
// 사업부마다 탑스탠다드 계정이 따로 있다. appId는 index.html의 사업부별 dataAppId, 계정은 GitHub Secrets
const TEAMS = [
    { id: "dm", appId: "dm-team-mr-hub-v3", idVar: "SHIP_ID", pwVar: "SHIP_PW" },
    { id: "onco", appId: "onco-team-mr-hub-v3", idVar: "SHIP_ONCO_ID", pwVar: "SHIP_ONCO_PW" },
];
const DRY_RUN = process.env.DRY_RUN !== "false";
// 이 시각 이전 신청은 자동 발송하지 않는다 (기존에 수기로 처리한 건 보호). 자동화 시작일로 바꿀 것
const SHIP_SINCE = new Date("2026-10-28T11:00:00+09:00").getTime();
// 주소록에 같은 이름이 여러 개인 사무소 → 주소(add1)에 이 글자가 있는 쪽을 고른다
const OFFICE_ADDR_HINT = { "제주사무소": "제주특별자치도" };
const STEP_SHIPPED = "2"; // 사이트 주문단계: 0 신청, 1 접수, 2 출고
// 예약 실행은 이 시각부터 동작 (그 전 신청은 이때 한꺼번에 처리). 수동 실행은 상관없음
const SCHEDULE_START = new Date("2026-10-29T00:00:00+09:00").getTime();
// 택배비 안전장치: 걸리면 발송하지 않고 '보류' 표시 → 관리자가 신청 내역에서 '발송 승인'해야 나간다
const LIMITS = {
    maxQty: 100,   // 1건 수량이 이보다 많으면 보류 (품목별 예외는 maxQtyByItem)
    maxQtyByItem: { "듀비에 당뇨수첩(32P)": 300 }, // 탑스탠다드 물품명 기준
    maxPerDay: 10, // 하루(KST) 등록 건수가 이만큼 차면 이후 신청은 보류
    dupDays: 7,    // 같은 사람이 같은 품목을 이 기간 안에 또 신청하면 보류
};
const DAY = 24 * 60 * 60 * 1000;

admin.initializeApp({ credential: admin.credential.cert(JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT)) });
const db = admin.firestore();
const dataOf = (appId) => db.collection("artifacts").doc(appId).collection("public").doc("data");

mkdirSync("screenshots", { recursive: true });

async function login(page, team) {
    // 사이트 페이지가 끝까지(load·networkidle) 안 뜨는 날이 있다 (2026-12-29 TimeoutError 2회).
    // 그래서 화면 뼈대(domcontentloaded)·주소 이동(commit)까지만 기다리고, 시간 초과면 한 번 더 시도한다
    for (let attempt = 1; attempt <= 2; attempt++) {
        try {
            await page.goto(`${SITE}/member/login.php`, { waitUntil: "domcontentloaded", timeout: 60000 });
            if (!page.url().includes("login.php")) return; // 앞 시도에서 이미 로그인됨
            await page.fill("#member_id", process.env[team.idVar]);
            await page.fill("#member_password", process.env[team.pwVar]);
            await Promise.all([
                page.waitForURL((u) => !u.href.includes("login.php"), { waitUntil: "commit", timeout: 60000 }),
                page.click("#frm input[type=image]"),
            ]);
            await page.waitForLoadState("domcontentloaded").catch(() => {});
            return;
        } catch (e) {
            const msg = String(e.message).split("\n")[0];
            if (attempt === 2) throw new Error(`[${team.id}] 로그인 실패 — ${team.idVar}/${team.pwVar} 확인 또는 사이트 응답 지연 (${msg})`);
            console.log(`[${team.id}] 로그인 대기 시간 초과, 다시 시도: ${msg}`);
        }
    }
}

// 계정마다 쿠키가 섞이지 않게 새 컨텍스트에서 연다
async function openPage(browser) {
    const page = await (await browser.newContext()).newPage();
    // 사이트의 alert은 닫고 기록만, "계속 등록하시겠습니까?" 같은 confirm은 취소
    page.on("dialog", async (d) => {
        console.log(`  [사이트 ${d.type()}] ${d.message().replace(/\s+/g, " ")}`);
        await (d.type() === "confirm" ? d.dismiss() : d.accept());
    });
    return page;
}

// 브로셔 제목 → 관리자 화면에서 지정한 탑스탠다드 물품명 (messages 문서의 shipItemName).
// 비어 있으면 제목을 그대로 사이트 물품명으로 쓴다 (제목을 사이트 이름과 똑같이 지은 경우)
async function loadItemNames(appId) {
    const snap = await dataOf(appId).collection("messages").where("category", "==", "제품 브로슈어").get();
    return new Map(snap.docs.map((d) => [d.data().title, (d.data().shipItemName || "").trim() || d.data().title]));
}

// 사이트 물품명으로 제품 키(gsKey)·물품 키(tgKey)·재고를 찾는다
function findItem(page, itemName) {
    return page.evaluate(async ({ itemName }) => {
        const $ = window.$;
        const tgoaId = $('form[id^="frm1_"] input[name=tgoa_id]').val();
        const tcKey = $('form[id^="frm1_"] input[name=tc_key]').val();
        const opts = await $.post("../distribution/register.php", { mode: "select_goods", tc_key: tcKey, tgoa_id: tgoaId, num: "1" });
        const products = [...$("<select>").html(opts)[0].options].filter((o) => o.value).map((o) => o.value);
        for (const gsKey of products) {
            const html = await $.post("../distribution/register.php", { mode: "goods_selected", gs_key: gsKey, dis_key: "", sch_text: "" });
            const hit = $("<div>").html(html).find(".inscnt").filter(function () {
                return $.trim($(this).closest("td").find("b").first().text()) === itemName;
            }).first();
            if (hit.length) return { gsKey, tgKey: hit.attr("tgkey"), stock: Number(String(hit.attr("stock")).replace(/,/g, "")) };
        }
        return null;
    }, { itemName });
}

// 물품신청 화면에서 1건 입력. submit이 false면 정보등록 직전까지만 확인한다.
// 사이트가 순서를 강제한다: 배송방법 → 출고물품 → 주소록 → 수취인 덮어쓰기 → 정보등록
async function sendParcel(page, req, itemName, { submit }) {
    await page.goto(`${SITE}/main/index.php`, { waitUntil: "domcontentloaded", timeout: 60000 });
    // 메인의 공지 팝업(.popup_drag)이 버튼 클릭을 가리므로 치운다
    await page.addStyleTag({ content: ".popup_drag { display: none !important; }" });
    await page.evaluate(() => window.get_page("/distribution/goods_ask_write.php"));
    const form = page.locator('form[id^="frm1_"]');
    await form.locator('select[name="tgoai_send[1]"]').waitFor();

    const item = await findItem(page, itemName);
    if (!item) throw new Error(`사이트에 "${itemName}" 물품이 없음`);
    const qty = Number(req.quantity);
    if (!(qty > 0)) throw new Error(`수량이 잘못됨: ${req.quantity}`);
    if (qty > item.stock) throw new Error(`재고 부족: ${itemName} 재고 ${item.stock} < 신청 ${qty}`);

    // 1) 배송방법 택배
    await form.locator('select[name="tgoai_send[1]"]').selectOption("2");

    // 2) 출고 물품 등록: 제품 선택 → 물품 수량 → 수량등록완료 ("계속 등록?"은 dialog 핸들러가 취소)
    await form.locator('input[onclick^="input_info"]').click();
    await page.locator('select[name=goods_selected] option[value="' + item.gsKey + '"]').waitFor({ state: "attached" });
    await page.locator("select[name=goods_selected]").selectOption(item.gsKey);
    const qtyInput = page.locator(`.inscnt[tgkey="${item.tgKey}"]`);
    await qtyInput.fill(String(qty));
    await page.locator('input[onclick^="input_good_ins"]:visible').first().click();
    await form.locator(`input[name="tg_key1[]"][value="${item.tgKey}"]`).waitFor({ state: "attached" });

    // 3) 주소록에서 사무소 검색·선택 → 사무소 주소가 채워진다
    await form.locator("#add_in_1").click();
    // 팝업이 처음 불러오는 전체 목록이 늦게 오면 검색 결과를 덮어쓰므로, 다 뜬 뒤에 검색한다
    await page.locator('[class*="addr-chk-item"]:visible').first().waitFor();
    await page.waitForLoadState("networkidle");
    const keyword = page.locator('input[placeholder="이름/메일/주소 검색"]');
    await keyword.fill(req.office);
    await keyword.press("Enter");
    await page.waitForLoadState("networkidle");
    // 검색 결과에는 주소만 겹치는 다른 항목도 섞여 나오므로 이름이 정확히 같은 항목이 보일 때까지 기다린다
    await page.waitForFunction((office) => [...document.querySelectorAll('[class*="addr-chk-item"]')]
        .some((b) => b.offsetParent !== null && decodeURIComponent(b.dataset.name || "") === office), req.office);
    const keys = await page.evaluate(({ office, hint }) => [...document.querySelectorAll('[class*="addr-chk-item"]')]
        .filter((b) => b.offsetParent !== null && decodeURIComponent(b.dataset.name || "") === office)
        .filter((b) => !hint || decodeURIComponent(b.dataset.add1 || "").includes(hint))
        .map((b) => b.dataset.key), { office: req.office, hint: OFFICE_ADDR_HINT[req.office] });
    if (keys.length !== 1) throw new Error(`주소록에서 "${req.office}"를 하나로 특정하지 못함 (${keys.length}건)`);
    await page.locator(`[class*="addr-chk-item"][data-key="${keys[0]}"]:visible`).check();
    await page.locator('input[onclick^="addr_select_done"]:visible').click();
    if (!(await form.locator('input[name="tgoai_add1[1]"]').inputValue())) throw new Error("사무소 주소가 채워지지 않음");

    // 4) 수취인·전화번호는 사무소 대신 신청자로, 메모에 출고 물품
    await form.locator('input[name="tgoai_name[1]"]').fill(req.requesterName);
    await form.locator('input[name="tgoai_phone[1]"]').fill(req.phone);
    await form.locator('input[name="tgoai_text[1]"]').fill(`${itemName} ${qty}부`);

    if (!submit) return null;

    // 5) 정보등록 → register.php가 {is_success, code(주문코드), tgoa_key, msg} JSON을 돌려준다
    const [res] = await Promise.all([
        page.waitForResponse((r) => r.url().includes("/distribution/register.php") && r.request().method() === "POST"),
        form.locator('input[onclick^="form_write"]').click(),
    ]);
    const data = await res.json();
    if (String(data.is_success) !== "1") throw new Error(`정보등록 실패: ${data.msg}`);
    return { orderNo: data.code, shipKey: String(data.tgoa_key) };
}

// 사이트 주문 상세의 주문단계·출고일자
function checkShipped(page, shipKey) {
    return page.evaluate(async (key) => {
        const html = await (await fetch(`/distribution/goods_ask_write.php?tgoa_key=${key}`)).text();
        const doc = new DOMParser().parseFromString(html, "text/html");
        const val = (n) => doc.querySelector(`[name="${n}"]`)?.value || "";
        return { step: val("tgoa_step"), outDate: val("tgoa_out_date") };
    }, shipKey);
}

// 오늘(KST) 0시의 timestamp
const todayStartKST = () => { const kst = Date.now() + 9 * 3600e3; return kst - (kst % DAY) - 9 * 3600e3; };

// 하루 한도는 계정(사업부)별로 센다
async function countSentToday(appId) {
    return (await dataOf(appId).collection("requests").where("shipSentAt", ">=", todayStartKST()).get()).size;
}

// 안전장치에 걸리면 보류 사유, 아니면 null
async function holdReason(appId, doc, req, itemName, sentToday) {
    const maxQty = LIMITS.maxQtyByItem[itemName] ?? LIMITS.maxQty;
    if (Number(req.quantity) > maxQty) return `수량 ${req.quantity}부 (1건 한도 ${maxQty}부 초과)`;
    if (sentToday >= LIMITS.maxPerDay) return `오늘 이미 ${sentToday}건 등록 (하루 한도 ${LIMITS.maxPerDay}건)`;
    const mine = req.empId
        ? dataOf(appId).collection("requests").where("empId", "==", req.empId)
        : dataOf(appId).collection("requests").where("requesterName", "==", req.requesterName);
    const dup = (await mine.get()).docs.find((d) => {
        const o = d.data();
        return d.id !== doc.id && o.brochureName === req.brochureName
            && (o.timestamp || 0) < (req.timestamp || 0) && req.timestamp - o.timestamp < LIMITS.dupDays * DAY;
    });
    if (dup) return `${LIMITS.dupDays}일 안에 같은 품목을 이미 신청함 (${dup.data().dateString})`;
    return null;
}

async function main() {
    if (process.env.GITHUB_EVENT_NAME === "schedule" && Date.now() < SCHEDULE_START) {
        console.log(`예약 실행은 ${new Date(SCHEDULE_START).toISOString()} 부터 — 이번엔 건너뜀`);
        return;
    }
    const browser = await chromium.launch();
    let page;
    let failures = 0, newHolds = 0;
    try {
        // 시험 입력: "물품명|사무소" 로 가짜 신청 1건을 정보등록 직전까지만 넣어 보고 끝낸다 (TEST_TEAM 계정으로)
        if (process.env.TEST_FILL) {
            const team = TEAMS.find((t) => t.id === (process.env.TEST_TEAM || "dm"));
            if (!team) throw new Error(`TEST_TEAM이 잘못됨: ${process.env.TEST_TEAM}`);
            page = await openPage(browser);
            await login(page, team);
            const [itemName, office] = process.env.TEST_FILL.split("|").map((s) => s.trim());
            await sendParcel(page, { requesterName: "테스트", phone: "010-0000-0000", quantity: 1, office }, itemName, { submit: false });
            await page.screenshot({ path: "screenshots/test-fill.png", fullPage: true });
            console.log(`시험 입력 성공 (등록 안 함): [${team.id}] ${itemName} 1부 → ${office}`);
            return;
        }

        for (const team of TEAMS) {
            const { appId } = team;
            if (!process.env[team.idVar] || !process.env[team.pwVar]) {
                console.log(`[${team.id}] 탑스탠다드 계정(${team.idVar}/${team.pwVar})이 없어 건너뜀`);
                continue;
            }
            page = await openPage(browser);
            await login(page, team);
            console.log(`[${team.id}] 로그인 성공 (DRY_RUN=${DRY_RUN})`);
            let sentToday = await countSentToday(appId);
            const itemNames = await loadItemNames(appId);
            const snap = await dataOf(appId).collection("requests").where("completed", "==", false).get();
            for (const doc of snap.docs) {
                const req = doc.data();
                const label = `[${appId}] ${req.requesterName} / ${req.brochureName} ${req.quantity}부 → ${req.office}`;
                try {
                    // 1) 아직 안 보낸 신청 → 사이트에 물품신청. 등록 직후 바로 기록해서 중복 발송을 막는다
                    if (!req.shipOrderNo) {
                        if ((req.timestamp || 0) < SHIP_SINCE) continue;
                        const itemName = itemNames.get(req.brochureName);
                        if (!itemName) throw new Error(`"${req.brochureName}"에 탑스탠다드 물품명이 지정되지 않음 (관리자 > 브로셔 품목)`);
                        if (!req.shipApproved) {
                            const reason = await holdReason(appId, doc, req, itemName, sentToday);
                            if (reason) {
                                // 새로 보류된 건만 실패로 세서 알림 메일이 한 번만 가게 한다
                                if (req.shipHold !== reason) {
                                    if (!DRY_RUN) await doc.ref.update({ shipHold: reason });
                                    newHolds++;
                                }
                                console.log(`보류: ${label} — ${reason}`);
                                continue;
                            }
                        }
                        const result = await sendParcel(page, req, itemName, { submit: !DRY_RUN });
                        if (!result) { console.log(`(DRY_RUN) 정보등록 직전까지 확인 완료: ${label}`); continue; }
                        await doc.ref.update({ shipOrderNo: result.orderNo, shipKey: result.shipKey, shipSentAt: Date.now() });
                        sentToday++;
                        console.log(`물품신청 등록: ${label} → ${result.orderNo}`);
                        continue;
                    }

                    // 2) 보낸 신청 → 사이트에서 출고되면 완료
                    const { step, outDate } = await checkShipped(page, req.shipKey);
                    if (step !== STEP_SHIPPED) continue;
                    if (DRY_RUN) { console.log(`(DRY_RUN) 출고 확인됨, 완료 처리 예정: ${label}`); continue; }
                    await doc.ref.update({ completed: true, shippedAt: Date.now(), shipOutDate: outDate });
                    console.log(`출고 완료 처리: ${label} (${outDate})`);
                } catch (e) {
                    // 한 건이 실패해도 나머지는 계속. 실행 결과는 실패로 남겨 GitHub 알림이 가게 한다
                    failures++;
                    console.error(`실패: ${label}\n  ${e.message}`);
                    await page.screenshot({ path: `screenshots/${doc.id}.png`, fullPage: true }).catch(() => {});
                }
            }
            await page.context().close();
        }
    } catch (e) {
        await page?.screenshot({ path: "screenshots/error.png", fullPage: true }).catch(() => {});
        throw e;
    } finally {
        await browser.close();
    }
    if (failures || newHolds) throw new Error(`실패 ${failures}건, 새로 보류 ${newHolds}건 — 위 로그 확인 (보류는 관리자 > 브로셔 신청 내역에서 '발송 승인')`);
}

main().catch((e) => { console.error(e); process.exit(1); });
