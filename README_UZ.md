# VisionAI — Telegram Mini App (Next.js App Router)

Bu bitta loyiha: Next.js frontend + API, Neon PostgreSQL, Cloudflare R2, Runway AI.
**Image → Video** (`gen4_turbo`, 5 s) va **Video → Video** (`aleph2`) rejimlari mavjud.
Shuningdek Telegram Stars to'lovlari, referral kreditlari va ko'p kishilik video almashtirish (LovelyRouter) bor. Har bir foydalanuvchi uchun rate limit bor (soatiga / kuniga): video tahlili 10 / 30, generatsiya 20 / 100, upload 60 / 300. `.env.example` dagi `*_PER_HOUR` / `*_PER_DAY` bilan o'zgartiriladi.

## 1. Hisoblar
1. @BotFather bot yarating va tokenni oling, Telegram'da Mini App uchun /newapp.
2. Neon'da loyiha oching; SQL Editor'da migratsiyalarni **shu tartibda, bir martadan** ishga tushiring:
   `sql/schema.sql` → `sql/upgrade_v2.sql` → `sql/upgrade_v2_1.sql` → `sql/upgrade_v2_2.sql` → `sql/upgrade_viggle.sql` → `sql/upgrade_rate_limits.sql` → `sql/upgrade_omni.sql` → `sql/upgrade_text_image.sql` → `sql/upgrade_swap_submitted.sql`.
   Faqat `schema.sql` yetarli emas: `credit_rates`, referral va `swap_projects` jadvallari keyingi fayllarda.

   **Qaysi migratsiyalar ishlaganini tekshirish.** SQL Editor'da:
   ```sql
   SELECT table_name FROM information_schema.tables WHERE table_schema='public' ORDER BY 1;
   ```
   To'liq bazada 8 ta jadval bo'ladi: `credit_rates, jobs, rate_limits, referral_awards, star_payments, swap_projects, topup_orders, users`.
   Agar `topup_orders`, `star_payments` yoki `swap_projects` yo'q bo'lsa (masalan, `relation "swap_projects" does not exist` xatosi chiqsa yoki kredit sotib olish ishlamasa), `upgrade_v2.sql` / `upgrade_v2_2.sql` o'tkazib yuborilgan.
   Bunday holatda **`sql/repair_missing_tables.sql`** ni ishga tushiring. U faqat yetishmayotgan jadvallarni va `swap_projects.submitted_at` ustunini qo'shadi, mavjud ma'lumotlarga tegmaydi va qayta ishga tushirilsa ham xavfsiz.
   ⚠️ Buning uchun `upgrade_v2.sql` ni qayta ishga tushirmang: u `jobs_mode_check` cheklovini faqat `image, video, act` bilan qayta yaratadi va `hd` / `text2img` rejimlarini buzadi.
   Skriptni albatta Vercel'dagi `DATABASE_URL` ko'rsatgan bazada ishga tushiring: Neon → Connect'dagi host (`ep-...`) Vercel'dagi qiymat bilan bir xil bo'lishi kerak.
3. Cloudflare R2'da `visionai-media` bucket yarating. R2 API tokens orqali object read/write kalitlarini yarating.
4. Runway Dev dashboard'dan API key va test balans oling. Oddiy Runway veb obunasi har doim API balansi degani emas.
5. Vercel'da GitHub orqali loyihani deploy qiling.

## 2. Environment Variables
`.env.example` -> `.env.local` qiling. "Required" bo'limidagi barcha o'zgaruvchilar majburiy; "Optional" bo'limi Viggle, ko'p kishilik almashtirish va bepul kreditlar uchun.
Production Vercel → Project → Settings → Environment Variables'ga ham shu kalitlarni kiriting; `SIGNUP_CREDITS=0` qoldiring.
**Token, DB URL va R2 kalitlarini NEXT_PUBLIC_ bilan e'lon qilmang.**

### HD + ovoz rejimi (Gemini Omni Flash)
"Photo to Video HD" — 720p, 9:16, ovozli video, 2 kredit/s (Google narxi ~$0.07/s). Yoqish tartibi:
1. Neon'da `sql/upgrade_omni.sql` ni ishga tushiring.
2. Vercel'ga `GEMINI_API_KEY` (aistudio.google.com) va `OMNI_ENABLED=<sizning Telegram ID>` qo'shing — karta faqat sizga ko'rinadi.
3. Sinovdan keyin `OMNI_ENABLED=all`. O'chirish: qiymatni bo'shating.
Video tayyor bo'lgach (yoki xato bo'lsa) Google'dagi interaction (rasm + video) avtomatik o'chiriladi. Taniqli shaxslar va bolalar rasmlarini Google rad etishi mumkin; kredit qaytariladi.

### Text to Image (prompt → rasm, Runway yoki Gemini)
Foydalanuvchi rasm tavsifini yozadi, AI'ni tanlaydi (Runway `gen4_image` 720p yoki Google Gemini `gemini-nano-banana-2.1` 1K) va shaklni belgilaydi (9:16, 1:1, 16:9). Narx: 1 kredit/rasm (Runway ~$0.05, Gemini ~$0.034). Narxni `credit_rates` jadvalidagi `text2img` qatori orqali o'zgartirasiz.
1. Neon'da `sql/upgrade_text_image.sql` ni ishga tushiring (`upgrade_omni.sql` dan keyin). Ishga tushirmasangiz, rasm yaratish foydalanuvchiga "This option is not available right now" (503) xatosini beradi, Vercel log'ida esa `Credit rate unavailable for mode "text2img"` yoziladi.
2. Runway hamisha mavjud. Gemini tanlovi `GEMINI_API_KEY` bo'lsa hamma uchun ko'rinadi (`OMNI_ENABLED` ga bog'liq emas).
Rasm R2'ga `results/<user>/<job>.png|jpg|webp` bo'lib saqlanadi; turi fayl baytlaridan aniqlanadi.

## 3. R2 CORS
R2 → Bucket → Settings → CORS Policy:
```json
[
  {
    "AllowedOrigins": ["https://YOUR_PROJECT.vercel.app", "http://localhost:3000"],
    "AllowedMethods": ["PUT", "GET", "HEAD"],
    "AllowedHeaders": ["Content-Type"],
    "ExposeHeaders": ["ETag"],
    "MaxAgeSeconds": 3600
  }
]
```
`YOUR_PROJECT` ni haqiqiy domeningizga almashtiring. HTTPS custom domen bo'lsa uni ham qo'shing.

### R2 lifecycle: eski upload'larni o'chirish
`uploads/` dagi manba rasm/videolar faqat generatsiya yoki swap boshlanganda kerak, shuning uchun ular **7 kundan keyin** avtomatik o'chiriladi. `results/` dagi tayyor videolar o'chirilmaydi. Yarim qolgan multipart upload'lar 1 kunda tozalanadi.
```bash
node --env-file=.env.local scripts/set-r2-lifecycle.mjs           # dry run: faqat ko'rsatadi
node --env-file=.env.local scripts/set-r2-lifecycle.mjs --apply   # yozadi (--days 14 bilan muddatni o'zgartirish mumkin)
```
Bucket'dagi boshqa lifecycle qoidalari saqlanib qoladi. Buning uchun **Admin Read & Write** R2 token kerak (app'ning Object Read & Write tokeni yetmaydi); admin tokenni faqat shu skript uchun ishlating, Vercel'ga qo'ymang.
Yoki dashboard orqali: R2 → bucket → Settings → Object lifecycle rules → Add rule: prefix `uploads/`, objects'ni 7 kundan keyin o'chirish.

### Fon sweeper (foydalanuvchi ilovani yopib qo'ysa)
Natijani R2'ga saqlash va muvaffaqiyatsiz task uchun kreditni qaytarish odatda status so'rovida, ya'ni foydalanuvchi ilovani ochib turganda bajariladi. Foydalanuvchi ilovani yopib qo'ysa, bu ishni `GET /api/cron/sweep` bajaradi. Uni `.github/workflows/sweep.yml` har 15 daqiqada chaqiradi. Sweeper:
- 5 daqiqadan eski va tugamagan job hamda swap'larni xuddi status route kabi bir qadam oldinga suradi: tayyor natijani saqlaydi, provayder xato bergan bo'lsa kreditni qaytaradi, boshlanmay qolgan render kreditini qaytaradi;
- tayyor, lekin Telegram'ga yuborilmagan swap videolarini chatga yuboradi;
- **24 soatda** tugamagan job yoki swap'ni (swap uchun muddat render boshlangan paytdan hisoblanadi) to'xtatadi, kreditni qaytaradi va provayderdagi task'ni bekor qiladi. Bu qoida foydalanuvchining status so'rovida ham ishlaydi.

Yoqish:
1. 20+ belgili tasodifiy qiymat yarating: `node -e "console.log(require('crypto').randomBytes(24).toString('base64url'))"`.
2. Vercel → Environment Variables: `CRON_SECRET=<qiymat>`, so'ng redeploy.
3. GitHub → repo → Settings → Secrets and variables → Actions → New repository secret: `CRON_SECRET` (xuddi shu qiymat) va `SWEEP_URL` (`https://YOUR_PROJECT.vercel.app`, oxirida `/` siz).
4. GitHub → Actions → Sweep → **Run workflow** bilan tekshiring: log'da `{"jobs":{...},"swaps":{...}}` chiqishi kerak.

Secret'lar o'rnatilmaguncha workflow ogohlantirish bilan o'tkazib yuboriladi, endpoint esa 503 qaytaradi. GitHub jadvalni bir necha daqiqa kechiktirib ishga tushirishi mumkin. Public repo'da 60 kun commit bo'lmasa, jadval to'xtatiladi: Actions sahifasidan qayta yoqing.

## 4. Ishga tushirish
```bash
npm install
cp .env.example .env.local
# .env.local ni to'ldiring
npm test
npm run dev
```
localhost:3000 demo login ishlaydi (faqat development), lekin Runway haqiqiy pullik API so'rovi yuboradi.
Production'da demo login ishlamaydi. Telegram ichida `/newapp` da Vercel HTTPS URL'ingizni yozing.

## 5. Test uchun kredit
Neon SQL Editor'da Telegram orqali bir marta Mini App'ni ochgandan keyin:
```sql
SELECT id, first_name, credits FROM users;
UPDATE users SET credits=2 WHERE id='TELEGRAM_ID';
```
Faqat o'zingizning haqiqiy Telegram ID bilan o'zgartiring. Narxlar `credit_rates` jadvalida, soniyasiga: image 1, act 2, video 6 kredit; ko'p kishilik almashtirish `SWAP_CREDITS_PER_SECOND` (standart 12). Bu Runway'ning haqiqiy narx birligi EMAS; moliyaviy riskga qarab narxni moslang.

## 6. Vercel deployment
GitHub'ga yuboring (`.env.local` hech qachon commit qilinmasin) → Vercel Import Project → Framework Next.js → Variables → Deploy. `npm run build` bilan tekshiring.
BotFather `/newapp` uchun Web App URL: `https://YOUR_PROJECT.vercel.app`.
Stars to'lovlari uchun webhook'ni bir marta ro'yxatdan o'tkazing:
```bash
node --env-file=.env.local scripts/set-webhook.mjs https://YOUR_PROJECT.vercel.app
```
`https://t.me/BOT_USERNAME/APP_SHORT_NAME` faqat app yaratilgandan keyin ishlaydi.

## 7. API xulosa
- `GET /api/me`: Telegram `initData` ni tekshirib user ochadi / kreditni qaytaradi.
- `POST /api/upload`: user'ga tegishli fayl uchun R2 signed PUT URL.
- `POST /api/generate`: R2 HEAD va ownership tekshiruvi, Neon kredit debiti, provayder task start. `text2img` uchun `{mode:'text2img', prompt, engine:'runway'|'gemini', aspect:'portrait'|'square'|'landscape'}`.
- `GET /api/status/:id`: task statusini provayderdan so'raydi; tayyor video yoki rasmni R2'ga ko'chiradi va signed GET URL beradi (`media: 'video'|'image'`).
- `GET /api/cron/sweep`: fon sweeper (`Authorization: Bearer <CRON_SECRET>` kerak), yuqoridagi "Fon sweeper" bo'limiga qarang.

Frontend `x-telegram-init-data` header'da `window.Telegram.WebApp.initData` yuboradi, server HMAC va `auth_date`ni tekshiradi.

## Muhim cheklovlar va production oldidan
- Bu MVP kod: tashqi xizmatlar uchun real API kalitlar bilan jonli end-to-end sinov bu muhitda qilinmagan.
- Video davomiyligi serverda MP4 faylning o'zidan o'lchanadi: video-to-video 2–10 s, Me in Video 3–30 s.
- Kredit yechish va qaytarish bitta SQL statement'da bajariladi; boshlanmay qolgan yoki muvaffaqiyatsiz task kreditlari avtomatik qaytariladi (`lib/billing.js`). Provider task boshlanib, ID'sini bazaga yozish bir necha urinishda ham muvaffaqiyatsiz bo'lsa, kredit qaytariladi va task provayderda bekor qilinadi (Runway, Gemini). Viggle task'ni bekor qilish imkonini bermaydi: bunday holat log'da `could not be recorded` deb ko'rinadi. Agar provayder javob bermay timeout bo'lsa, task ID umuman kelmaydi, bunday task'ni avtomatik bekor qilib bo'lmaydi.
- Ko'p kishilik almashtirishda render so'rovi provayderga yetmay uzilsa (timeout), loyiha `SUBMITTING` holatida qoladi. 10 daqiqadan keyin keyingi status so'rovi kreditni qaytaradi va loyihani qayta `READY` qiladi. Buning uchun `sql/upgrade_swap_submitted.sql` ni **deploy'dan oldin** ishga tushiring: busiz `/api/swap/render` ishlamaydi.
- R2 yuklangan media turi sarlavha orqali tekshiriladi; fayl mazmunini tekshirish, malware/moderatsiya, rate limits, GDPR retention/deletion, foydalanish huquqi, referral abuse himoyasi qo'shilishi kerak.
- Tayyor natijani R2'ga saqlash `/api/status` ichida yoki fon sweeper'ida bajariladi; katta natijalarda Vercel vaqt limiti bo'lishi mumkin. Katta miqyos uchun queue/worker bilan ajrating.
- Runway AI API kreditlari pullik bo'lishi mumkin; bepul signup kreditini production'da ehtiyotkorlik bilan oching.
- Foydalanuvchi yuborgan media ustida ishlash huquqi mavjud bo'lishi shart.
- Video havolasi importi MVP'da yo'q; foydalanuvchi video faylini upload qiladi. Keyin ruxsatli HTTPS video URL va SSRF himoyasi qo'shilishi mumkin.
