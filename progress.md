# VisionAI — loyiha holati va reja

Oxirgi yangilanish: **2026-12-04**. Repo: `anvarali1996/newproject` (**public** — bu faylga kalit, parol, baza manzili yoki foydalanuvchi ID'larini yozmang).

---

## 1. Loyiha haqida

**VisionAI** — Telegram Mini App. Foydalanuvchi rasm yoki video yuklaydi, AI undan video yoki rasm yaratadi. Ish uchun kredit to'lanadi, kreditlar Telegram Stars bilan sotib olinadi.

**Texnologiyalar:** Next.js 15 (App Router, frontend va API bitta loyihada), Neon PostgreSQL, Cloudflare R2 (fayllar), Vercel (hosting), GitHub Actions (CI va fon sweeper).

**Production:** https://newproject-tan-two.vercel.app

### Rejimlar

| Rejim | Kod nomi | Provayder | Narx |
|---|---|---|---|
| Photo to Video | `image` | Runway `gen4_turbo` | 1 kredit/s (5 yoki 10 s) |
| Photo to Video HD (720p, ovozli) | `hd` | Google Gemini Omni Flash (`OMNI_ENABLED` bilan yoqiladi) | 2 kredit/s |
| Me in Video | `act` | Runway Act-Two yoki Viggle (`VIDEO_PROVIDER`) | 2 kredit/s (3–30 s) |
| Video Remix — uslub | `video` | Runway `aleph2` | 6 kredit/s (2–10 s) |
| Video Remix — odamlarni almashtirish | swap | Lovely Router (MiniMax H3) — **hali yoqilmagan** | 12 kredit/s |
| Text to Image | `text2img` | Runway `gen4_image` yoki Gemini Nano Banana (foydalanuvchi tanlaydi) | 1 kredit/rasm |

Narxlar `credit_rates` jadvalida, swap narxi esa `SWAP_CREDITS_PER_SECOND` da.

**Kredit paketlari (Stars):** Starter 10 kredit = 100 ⭐, Creator 30 = 270 ⭐, Pro 75 = 600 ⭐.
**Referral:** yangi do'st uchun +2 kredit, kuniga 10 ta, jami 100 ta gacha.

### Ishlash tartibi
1. Telegram `initData` imzosi tekshiriladi (`lib/auth.js`).
2. Fayl R2'ga to'g'ridan-to'g'ri yuklanadi. Signed URL fayl hajmi va turiga bog'langan (`/api/upload`).
3. `/api/generate`: kredit yechiladi va job yaratiladi — ikkalasi bitta SQL'da. Keyin provayderda task boshlanadi.
4. `/api/status/:id`: natija tayyor bo'lsa R2'ga saqlanadi, xato bo'lsa kredit qaytariladi.
5. **Fon sweeper** har 15 daqiqada xuddi shu ishni foydalanuvchi ilovani yopib qo'ygan job va swap'lar uchun bajaradi. 24 soatda tugamagan ish to'xtatiladi va kredit qaytariladi.

### Muhim fayllar
- `app/page.jsx` — butun interfeys (bitta sahifa).
- `app/api/*` — route'lar: `generate`, `status`, `upload`, `me`, `pricing`, `shop/invoice`, `telegram/webhook`, `swap/*`, `cron/sweep`.
- `lib/billing.js` — kredit bilan bog'liq barcha SQL (har biri atomik).
- `lib/job-progress.js`, `lib/swap-progress.js` — job va swap'ni oldinga suradigan mantiq (status route va sweeper ikkalasi ishlatadi).
- `lib/sweep.js` — fon sweeper.
- `lib/providers/*` — Runway, Viggle, Omni, Gemini (hammasi bitta start/poll/cleanup interfeysida).
- `sql/` — migratsiyalar (tartibi README'da), shuningdek `repair_missing_tables.sql`.
- `__tests__/` — 107 ta test. Billing SQL haqiqiy Postgres'da (PGlite) sinaladi.

### Sozlamalar (faqat nomlari)
- **Vercel:** `TELEGRAM_BOT_TOKEN`, `TELEGRAM_BOT_USERNAME`, `TELEGRAM_APP_SHORT_NAME`, `TELEGRAM_WEBHOOK_SECRET`, `DATABASE_URL`, `R2_*`, `RUNWAY_API_KEY`, `GEMINI_API_KEY`, `OMNI_ENABLED`, `CRON_SECRET`; ixtiyoriy: `VIGGLE_API_KEY`, `LOVELY_API_KEY`, rate limit'lar, `SIGNUP_CREDITS`. To'liq ro'yxat `.env.example` da.
- **GitHub Secrets:** `CRON_SECRET` (Vercel'dagi bilan bir xil), `SWEEP_URL`.

### Tekshirish
```bash
npm test          # 107 ta test
npm run build
```
Sweeper'ni qo'lda ishga tushirish: GitHub → Actions → **Sweep** → Run workflow.

---

## 2. Qilingan ishlar (2026-12-04)

### PR #2 — to'lovlar va ishonchlilik
- Swap render provayderga yetmay uzilsa, loyiha `SUBMITTING` holatida qotib qolardi va kredit qaytmasdi. Endi 10 daqiqadan keyin kredit qaytariladi va loyiha qayta ochiladi (`submitted_at` ustuni qo'shildi).
- Frontend: eski job'ning sekin so'rovi yangi job ekranini buzib, cheksiz polling qilardi. Tuzatildi.
- Telegram login muddati o'tganda (401) polling endi to'xtaydi.
- Stars to'lovidan keyin balans bir necha marta yangilanadi.
- Stars webhook buyurtmani endi indeks orqali topadi. To'lov SQL'i testlar bilan qoplandi (kredit ikki marta qo'shilmaydi).
- UUID qat'iy tekshiriladi: ilgari noto'g'ri ID 500 xato berardi.
- `SWAP_CREDITS_PER_SECOND` noto'g'ri yozilsa narx `NaN` bo'lardi. Tuzatildi.
- Narx topilmasa foydalanuvchi aniq 503 xabarini oladi.
- Yuz preview'i faqat JPEG, PNG va WebP qabul qiladi (SVG orqali XSS oldi olindi).

### Bazani tuzatish
- Production bazada `topup_orders`, `star_payments` va `swap_projects` jadvallari yo'q edi: `upgrade_v2.sql` va `upgrade_v2_2.sql` ishga tushirilmagan. Shu sababli **Stars orqali kredit sotib olish ishlamasdi**.
- `sql/repair_missing_tables.sql` yozildi va bazada ishga tushirildi. Endi 8 ta jadvalning hammasi bor.

### PR #3 — fon sweeper
- Natijani saqlash va kreditni qaytarish ilgari faqat foydalanuvchi ilovani ochganda bajarilardi. Endi GitHub Actions har 15 daqiqada `/api/cron/sweep` ni chaqiradi.
- 24 soatda tugamagan job yoki swap to'xtatiladi, kredit qaytariladi va provayderdagi task bekor qilinadi.
- Provayder task'ining ID'si bazaga yozilmasa, 3 marta qayta uriniladi. Baribir yozilmasa, task bekor qilinadi.
- Runway uchun cleanup qo'shildi (`DELETE /v1/tasks/{id}`).
- Swap: kredit qaytarilgan (`FAILED`) loyiha endi kech kelgan provayder javobi bilan qayta tirilmaydi.
- Barcha server va bot xabarlari ingliz tilida.

### Sweeper yoqildi
- `CRON_SECRET` Vercel va GitHub'ga, `SWEEP_URL` esa GitHub'ga qo'shildi.
- Birinchi yurishda bir oydan beri qotib qolgan "Me in Video" job topildi va foydalanuvchiga 12 kredit qaytarildi. Hozir tugamay qolgan job yo'q.

---

## 3. Qilinadigan ishlar

### Birinchi navbatda
- [ ] **Multi-person swap'ni yoqish yoki yoqmaslik bo'yicha qaror** (`LOVELY_API_KEY`).
  - Kalit: lovelyrouter.com/signup → balansni to'ldirish ($5 dan) → dashboard → API keys → New key → Vercel'ga `LOVELY_API_KEY` → redeploy.
  - Narx: almashtirilgan har soniya $0.12, tahlil har soniya $0.01. To'langan pul qaytarilmaydi.
  - ⚠️ MiniMax litsenziyasi **AQSh, YI, Buyuk Britaniya va Janubiy Koreya**da ishlatishni taqiqlaydi. Provayder buni tekshirmaydi, javobgarlik bizda.
  - ⚠️ Videodagi har bir odam **18+** yoshda bo'lishi va rozilik bergan bo'lishi kerak.
- [ ] **Tasdiqlash matniga 18+ shartini qo'shish** (`app/page.jsx`, swap katakchasi). Kalit qo'yilishidan oldin qilinishi kerak.

### Kuzatish (production log'larida)
- [ ] Birinchi Runway job'idan keyin Vercel log'larida `[runway] cleanup failed` bormi, tekshirish. Runway `DELETE` faqat mock bilan sinalgan, haqiqiy API'da tekshirilmagan.
- [ ] Log'larda `PAID BUT NOT CREDITED` (Stars to'langan, lekin kredit tushmagan) va `could not be recorded` (yetim task) uchun alert sozlash. Bu holatlar hozir faqat log'ga yoziladi.
- [ ] Sweeper natijalarini vaqti-vaqti bilan GitHub → Actions → Sweep sahifasida ko'rib turish.

### Kichik texnik ishlar
- [ ] `saveResult` (`lib/r2.js`): provayder `Content-Length` yubormasa, yuklanayotgan fayl hajmiga qat'iy chek yo'q.
- [ ] Telegram bot `/start` ga javob bermaydi. Tayyor videoni Telegram'ga yuborish faqat swap'lar uchun ishlaydi, oddiy job'lar uchun emas.
- [ ] Viggle'da task'ni bekor qiladigan API yo'q, shuning uchun uning yetim task'lari faqat log'ga yoziladi.
- [ ] Stars to'lovini qaytarish (refund) hozircha ishlanmaydi.
- [ ] Job'lar ko'payganda sweeper so'rovi uchun `jobs(status)` bo'yicha indeks qo'shish.

### Production oldidan (README'dan)
- [ ] Yuklangan fayllarni tekshirish: moderatsiya va malware.
- [ ] Foydalanuvchi ma'lumotlarini o'chirish (GDPR va saqlash muddati).
- [ ] Referral suiiste'mol qilinishidan himoya.
- [ ] Narxlarni haqiqiy provayder xarajatlari bilan solishtirib qayta ko'rish.

### Eslatmalar
- Public repo'da 60 kun commit bo'lmasa, GitHub sweeper jadvalini to'xtatadi. Uni Actions sahifasidan qayta yoqish kerak.
- Yangi SQL migratsiyalarni **deploy'dan oldin** Neon'da ishga tushiring.
- `upgrade_v2.sql` ni hech qachon qayta ishga tushirmang: u `hd` va `text2img` rejimlarini buzadi.
