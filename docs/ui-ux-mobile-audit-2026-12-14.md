# Mobile & Tablet UI/UX Audit and Fix Plan (`apps/web`)

**Date:** 2026-12-14  
**Repo:** `AbhishekGadmale/Social-Media-Handler`  
**Branch:** `audit/mobile-ui-ux`  
**Base `origin/main` SHA:** `c55f8c8dbce03b89b322e8f4f1f3a7c49ceebb30`  
**Scope:** Audit and remediation plan only (zero source code modified).  

---

## 1. Executive Summary

A live-rendered headless Chromium audit of the production Next.js build (`apps/web`, `next start`) was executed across **4 viewports** (`360x740` Android, `390x844` iPhone, `768x1024` portrait tablet, and `1440x900` desktop baseline) covering **40 route/state scenarios** (158 Playwright viewport passes plus targeted follow-up captures for `publishing` populated/empty and `clients` create modal), paired with source inspection.

### Issue Count by Severity (Deduplicated Across Routes × Viewports)

| Severity | Count | Summary |
|---|---:|---|
| **BLOCKS TASK** | **6** | Shell horizontal `overflow-hidden` traps overflowing controls (`MUA-01`); Accounts connect buttons clip off-screen unreachably (`MUA-02`); Billing GST invoice `Download PDF` clipped off-screen (`MUA-03`); `768x1024` tablet Post Detail clips all Approval/Schedule/Publish/Delete controls (`MUA-04`); Team Members & Invitations tables expand viewport to `907px`/`1171px` while clipping role/remove/resend/revoke (`MUA-05`); Publishing list titles crush to ~7–9 characters beside inline badges on `360x740` (`MUA-06`). |
| **DEGRADES** | **11** | Dashboard resend form protrudes outside banner (`MUA-07`); `<16px` inputs/selects trigger iOS auto-zoom (`MUA-08`); systemic `<44px` tap targets (`Button` primitive, shell menu/nav, inline icon buttons, `MUA-09`); Legal tables & long URLs expand `/privacy` viewport to `383px` (`MUA-10`); Post Detail `TargetCard` crushes account names to `32–58px`, schedule row lacks wrap, overlays lack scroll (`MUA-11`); Modals lack `max-h-[90dvh] overflow-y-auto` (`MUA-12`); Discovery list truncates long account names and crowds footer (`MUA-13`); Excessive `p-8`/`p-6` page padding wastes `48–64px` on `360px` (`MUA-14`); Truncated workspace/account names + `min-w-[240px]` & orphaned mobile chevron in Analytics (`MUA-15`); Settings header icons shrink beside wrapped text (`MUA-16`); `10px–11px` micro-copy on badges/hints (`MUA-17`). |
| **COSMETIC** | **4** | AccountCard client badge wraps + inconsistent mobile alignment (`MUA-18`); Account Analytics hero wraps title to 3 lines + tall fixed `400px` chart (`MUA-19`); Billing active banner badge wrap (`MUA-20`); Landing hero `text-4xl` wraps 7 lines pushing CTAs near bottom of `740px` fold (`MUA-21`). |
| **Total** | **21** | **6 `BLOCKS TASK` / 11 `DEGRADES` / 4 `COSMETIC`** |

### Desktop Baseline (`1440x900`)
All 39 desktop baseline passes had **zero** horizontal overflow (`docSw = 1440`), **zero** clipped controls, and **zero** overflowing tables. Desktop layout is healthy and must remain regression-free during mobile/tablet fixes.

---

## 2. Audit Methodology & Route Coverage Matrix

### Runtime Environment
- Built production bundle (`pnpm turbo run build --filter=@agency-os/web`) served via `next start` on loopback (`deviceScaleFactor: 2`).
- API responses (`/api/v1/**`) mocked via Playwright `page.route` using production schema shapes (active, unverified, empty, error, `CHANGES_REQUESTED`, `FAILED`, Founding subscription, client-scoped members/invitations).
- Automated DOM checks collected: `window.innerWidth` vs `documentElement.scrollWidth`, visible elements exceeding viewport bounds, controls clipped by ancestor `overflow-hidden`/`overflow-clip`, table width vs wrapper width & `overflow-x`, clickable tap dimensions (`<44px`), overlapping interactive boxes, input/select/textarea `font-size < 16px`, text truncation (`scrollWidth > clientWidth`), micro-typography (`<12px`), dialog bounds, and sticky/fixed bars.
- **Playwright Script Filter Notes (False Positives Removed):**
  - Initial `mobile-audit.mjs` matched `workspaces/ws-1/posts?` against `url.pathname` (which omits query strings), causing `23-publishing-populated` and `24-publishing-empty` to hit the error boundary; re-verified in `diag.mjs` matching `workspaces/ws-1/posts` across all 4 viewports (`23-publishing-populated-REAL__360x740.png` caught `MUA-06`, while `24-publishing-empty` passed cleanly).
  - Initial `37-clients-create-modal` searched `/add client/i` instead of `"New Client"`; re-verified in `diag.mjs` clicking `"New Client"` across all 4 viewports (`37-clients-create-modal-REAL__360x740.png`).
  - Automated box-overlap hits on `19-shell-mobile-drawer` (`z-50` drawer above obscured background), `32-billing-cancel-modal` (`z-50` modal above backdrop-covered background buttons), `13-legal-refund` (`Terms §4` / `Privacy Policy §7` inline link line-box touch), and `02-signup` (`Terms of Service` / `Privacy Policy` inline link line-box touch) were inspected visually and confirmed non-overlapping.

### Route Coverage Matrix

| Area | Route(s) Audited | States Checked | Notes |
|---|---|---|---|
| **Landing** | `/` | Populated (`01-landing`) | Renders `0px` horizontal overflow; tap targets `<44px` + mobile H1 height noted (`MUA-09`, `MUA-21`). |
| **Signup** | `/signup` | Populated (`02-signup`) | `sm:text-sm` triggers `14px` inputs at `768x1024` (`MUA-08`); `16x16` consent checkboxes (`MUA-09`). |
| **Login** | `/login` | Populated (`03-login`) | `sm:text-sm` triggers `14px` inputs at `768x1024`; `38px` submit button (`MUA-08`, `MUA-09`). |
| **Password Reset & Verify** | `/forgot-password`, `/reset-password`, `/verify-email`, `/accept-invite` | Form, valid/success, invalid/error (`04`–`08`) | Same `sm:text-sm` (`768px`) and `38px` submit controls; note `/accept-invite` is absent from `PUBLIC_ROUTES` in `auth-guard.tsx:8-19` so unauthenticated `/accept-invite` bounces to `/login`. |
| **Dashboard** | `/dashboard` | Unverified (`09`), empty memberships (`10`) | Resend form protrudes out of banner box at `360x740` (`MUA-07`), `14px` input (`MUA-08`). |
| **Accounts / Connect** | `/[workspaceId]/accounts` | 1-connected/3-to-connect (`15`), 4-connected (`16`), empty (`17`), error (`18`) | Reproduces exact production bug: Connect buttons clip left/right off-screen & cannot scroll (`MUA-01`, `MUA-02`). |
| **Account Discovery** | `/[workspaceId]/accounts/discovery` | Populated (`21`), expired (`22`) | Long names truncate to `154px`; footer `"3 of 3\nselected"` crowds small buttons (`MUA-13`). |
| **Publishing & Calendar / Schedule** | `/[workspaceId]/publishing` | Populated (`23`), empty (`24`) | Note: no dedicated `/calendar` page exists in `apps/web/src/app`; status/scheduling lives in `/publishing` + `/publishing/[postId]`. Populated view crushes titles to ~7–9 chars (`MUA-06`). |
| **New Post Composer** | `/[workspaceId]/publishing/new` | Composer + `MediaUploader` (`25`) | `p-8` wastes `64px`; `sm:text-sm` `14px` textarea at `768x1024`; `ArrowLeft` `20x20` & `MediaUploader` remove `X` `~28px` (`MUA-08`, `MUA-09`, `MUA-14`). |
| **Post Detail & Approvals** | `/[workspaceId]/publishing/[postId]` | `FAILED` IG + `PUBLISHED` LI + `DRAFT` YT + `CHANGES_REQUESTED` (`26`) + source review of `PENDING`/`UNKNOWN` | Critical `768x1024` 2-col squeeze clips all 11 approval/target/schedule/delete controls (`MUA-04`); `360x740` crushes TargetCard account names to `32–58px` (`MUA-11`). Note: no standalone `/approvals` route exists; approval UI lives in `ApprovalCard`. |
| **Analytics & Reports** | `/[workspaceId]/analytics`, `/[workspaceId]/analytics/[accountId]` | Populated (`27`, `29`), empty (`28`, `30`) | Report filter inputs `14px` (`MUA-08`); `min-w-[240px]` + `36x36` chevron + `11px` badges (`MUA-15`, `MUA-17`); account hero wraps 3 lines + `400px` chart (`MUA-19`). |
| **Billing** | `/[workspaceId]/billing` | Active + processing (`31`), cancel modal (`32`), trial/empty invoices (`33`), `banner-cancelling` code check | Invoice table `621px` clipped unscrollably by `overflow-hidden`, hiding `Download PDF` on `360/390/768` (`MUA-03`). |
| **Team** | `/[workspaceId]/team` | Populated (`34`), 1-member (`35`) | `927px`/`906px` tables force viewport zoom `vw=907/1171` while clipping columns & hiding actions (`MUA-05`), `26x26` Remove icon (`MUA-09`). |
| **Clients & White-Label** | `/[workspaceId]/clients` | Populated (`36`), create modal (`37`), empty (`38`) | Modal `482px` tall lacks scroll (`overflowY: visible`), `14px` inputs, `20x20` close `X` (`MUA-08`, `MUA-09`, `MUA-12`). |
| **Settings** | `/[workspaceId]/settings` | Populated sessions (`39`), empty sessions (`40`) | Header `Lock`/`Shield`/`Palette` icons crush without `shrink-0` (`MUA-16`); `sm:text-sm` `14px` inputs at `768px` (`MUA-08`); `28px` `Revoke` (`MUA-09`). |
| **Legal Pages** | `/privacy`, `/terms`, `/refund-cancellation`, `/data-deletion` | Full render (`11`–`14`) | `/privacy` widens `vw` to `383px` on `360x740`; `p-8` leaves `264px` container clamping tables (`MUA-10`). |

---

## 3. Detailed Findings Table

| ID | Route / Page | Viewports | Severity | Measured / Visual Evidence | Code Root Cause (`file` + line + class/style) |
|---|---|---|---|---|---|
| **MUA-01** | Workspace Shell (`/[workspaceId]/*`) & Root Body (`/privacy`, `/team`) | `360x740`, `390x844`, `768x1024` | **BLOCKS TASK** | Shell slices horizontally overflowing controls invisibly without horizontal scroll (e.g. `accounts` buttons at `l:-152`, `billing` `Download PDF` at `l:562`). Unclipped root flex pages expand mobile `innerWidth` (`383px` on `/privacy`, `907px`/`1171px` on `/team`). | `apps/web/src/components/dashboard-shell.tsx:218` (`overflow-hidden`), `:346` (`min-w-0 overflow-hidden`), `:363` (`overflow-y-auto` without `overflow-x-clip`); `apps/web/src/app/layout.tsx:30` (`flex flex-col` lacking `overflow-x-clip` / `min-w-0`). |
| **MUA-02** | Accounts (`/[workspaceId]/accounts`) | `360x740`, `390x844`, `768x1024` | **BLOCKS TASK** | **Populated (`15`):** at `360x740` (`15-accounts-1connected-4btns__360x740.png`), `Connect YouTube` sits at `rect:{l:-152,r:1,w:153}` (unreachable off-left) leaving only LinkedIn & Facebook; at `390x844` `l:-122,r:31`; at `768x1024` `Connect Facebook` clips right at `l:735,r:893`. **Empty (`17`):** `Connect YouTube` & `Connect Instagram` clip off BOTH edges (`360px`: `l:-144` & `r:504`; `390px`: `l:-129` & `r:519`; `768px`: `l:188` overlaps sidebar `51px`, `r:836`). | `apps/web/src/app/[workspaceId]/accounts/page.tsx:226-228` (`flex flex-col items-end gap-2` + `<div className="flex gap-2">` lacking `flex-wrap`) and `:398-399` (`flex flex-col items-center gap-2` + `<div className="flex gap-2">` lacking `flex-wrap`). |
| **MUA-03** | Billing (`/[workspaceId]/billing`) | `360x740`, `390x844`, `768x1024` | **BLOCKS TASK** | Invoice History `<table className="min-w-full">` measures `621px` wide inside a `294px` (`360px`), `324px` (`390px`), or `446px` (`768px`) container with `overflow-x: hidden`. `Total Amount`, `Status`, and `Download PDF` (`360px`: `l:562,r:630`; `768px`: `l:818,r:886`) are cut off and unscrollable. | `apps/web/src/app/[workspaceId]/billing/page.tsx:614` (`<div className="bg-white border rounded-lg overflow-hidden shadow-sm">` lacks inner `overflow-x-auto` wrapper and mobile stacked cards). |
| **MUA-04** | Post Detail (`/[workspaceId]/publishing/[postId]`) | `768x1024` (tablet) | **BLOCKS TASK** | `26-publishing-detail__768x1024.png` + `CLIP(11)`: left column crushes `Content` + `Attached Media` to ~`100px`, while the entire right column (`Client Approval` badge, `"Send for Approval"`, failure reason, `Title` input, `Privacy`, `Category`, `Tags`, `Retry`, `Schedule`, `Delete Post`, `"Select Account"` + `+`) overflows right off screen up to `r:860` (`vw:768`), unreachable. | `apps/web/src/components/dashboard-shell.tsx:230` (persistent `w-64` sidebar at `md:` leaves only `512px`); `apps/web/src/app/[workspaceId]/publishing/[postId]/page.tsx:217,218,280` (`p-8 ... flex flex-col md:flex-row gap-8`, `flex-1` without `min-w-0`, fixed `md:w-96` [`384px`], leaving `512 - 64 - 32 - 384 = 32px`). |
| **MUA-05** | Team & Members (`/[workspaceId]/team`) | `360x740`, `390x844`, `768x1024` | **BLOCKS TASK** | `34-team-populated__360x740.png`: Members table (`927px`) and Invitations table (`906px`) sit inside `310px`/`340px`/`446px` wrappers. Blink zooms viewport out to `vw=907` (`360/390`) and `1171` (`768`) leaving empty whitespace while clipping `"ROL..."` / `"Ow..."` and hiding `Role` `<select>` (`l:776..894`), `Client` `<select>` (`l:728..894`), `Remove` (`26x26px`, `l:902..928`), `Resend` (`l:760..829`), and `Revoke` (`l:837..907`). | `apps/web/src/app/[workspaceId]/team/page.tsx:485-655,670-738` (`table.min-w-full` with `px-6 py-4 whitespace-nowrap` on every cell and wide inline selects, no `<md:` card layout). |
| **MUA-06** | Publishing List (`/[workspaceId]/publishing`) | `360x740`, `390x844` | **BLOCKS TASK** | `23-publishing-populated-REAL__360x740.png`: `"Festive la..."` and `"A very l..."` truncate after ~7–9 characters when `ApprovalBadge` + `StatusBadge` (`shrink-0`, ~`220px` total) occupy the same horizontal flex row as the title, making posts indistinguishable on phones. | `apps/web/src/app/[workspaceId]/publishing/page.tsx:146-151` (`<div className="flex items-center justify-between mb-1"><p className="... truncate">` beside `<div className="ml-2 flex-shrink-0 flex items-center gap-2">`). |
| **MUA-07** | Dashboard (`/dashboard`) — Unverified Banner | `360x740` | **DEGRADES** | `09-dashboard-unverified__360x740.png`: `"Resend verification email"` button protrudes ~`35px` outside the right edge of the amber alert box and expands document viewport width (`vw: 364`). | `apps/web/src/app/dashboard/page.tsx:84,91` (`<form className="flex items-center gap-2">` without `flex-wrap`/`flex-col sm:flex-row`, combined with default-width `<input>`). |
| **MUA-08** | Forms Across Auth & Workspace Pages (iOS Auto-Zoom Inputs `<16px`) | `360x740`, `390x844`, `768x1024` | **DEGRADES** | Computed `font-size: 12px` or `14px` triggers iOS Safari viewport zoom on focus:<br>• Phones + Tablet (`12px`/`14px` always): `dashboard` resend (`14px`), `data-deletion` lookup (`14px`), `account-card` client `<select>` (`12px`), `publishing/[postId]` `datetime-local` (`12px`) & change-request `<textarea>` (`12px`), `analytics` report filters (`reportFrom`, `reportTo`, `reportClient`, `reportAccount` `14px`), `team` invite email/role (`14px`) & table role/client `<select>` (`12px`), `clients` modal 4 inputs (`14px`).<br>• Touch Tablet `768x1024` (`sm:text-sm` hits `14px` at `>=640px`): `/signup` (6 inputs), `/login` (2), `/forgot-password` (1), `/reset-password` (2), `/verify-email` (1), `/publishing/new` textarea, `/publishing/[postId]` content/title/YT options/reconcile, `/settings` (6 inputs). | Explicit `text-sm`, `text-xs`, or `sm:text-sm` in `dashboard/page.tsx:91`, `data-deletion/page.tsx:159`, `account-card.tsx:136`, `analytics/page.tsx:430,447,470,500`, `team/page.tsx:381,403,435,580,616`, `clients/page.tsx:471,489,508,527`, `publishing/[postId]/page.tsx:239,316,550,921,933,958,980,1035,1064,1250,1264,1275`, `publishing/new/page.tsx:100`, `settings/page.tsx:420,439,461,534,557,593`, `login/page.tsx:245,269`, `signup/page.tsx:558,578,598,619,638,658`, `forgot-password/page.tsx:111`, `reset-password/page.tsx:185,205`, `verify-email/page.tsx:183`. |
| **MUA-09** | Global Shell, `Button` Primitive, & Inline Interactive Controls (`<44px` Touch Targets) | `360x740`, `390x844`, `768x1024` | **DEGRADES** | Measured below WCAG `44x44px` minimum:<br>• `DashboardShell` hamburger `32x32px`; drawer nav links & `Sign out` `223x36px`; mobile drawer lacks explicit close (`X`) button & Escape handler.<br>• `Button` variants: `default` `h-8` (`32px`), `sm` `h-7` (`28px`), `xs` `h-6` (`24px`), `lg` `h-9` (`36px`), `icon` `32x32px`.<br>• Custom buttons/links: `team` Remove (`26x26px`), `clients` Delete Confirm/Cancel (`28px`) & Modal `X` (`20x20px`), `account-card` Grant Publishing (`24px`), `media-uploader` remove `X` (`~28x28px`), `publishing` `ArrowLeft` (`20x20px`), `settings` Revoke (`60x28px`) & Color picker (`36x36px`), `analytics` row chevron (`36x36px`), `signup` checkboxes (`16x16px`), `landing` header Sign in (`63x36px`) & CTA (`110x36px`), `dashboard` Sign out (`47x20px`). | `dashboard-shell.tsx:230-343,302,333,351`; `ui/button.tsx:23-33`; `team/page.tsx:643,719,727`; `clients/page.tsx:388,397,408,417,440`; `account-card.tsx:175,219,239,259,268,309`; `media-uploader.tsx:378`; `publishing/new/page.tsx:81`; `publishing/[postId]/page.tsx:220`; `settings/page.tsx:345,581`; `analytics/page.tsx:615`; `signup/page.tsx:677,713`; `page.tsx:41,47`. |
| **MUA-10** | Legal Pages (`/privacy`, `/data-deletion`, `/terms`, `/refund-cancellation`) | `360x740`, `390x844` | **DEGRADES** | On `/privacy` (`360x740`), document & `vw` widen to `383px` (`23px` horizontal overflow; card `p-8` has `sw:367 > cw:328`), tables measure `378px`/`501px` inside `264px` wrapper (`392px` on `/data-deletion`). Long URLs (`https://gadmaletechnologies.com/data-deletion`, `https://security.google.com/settings/security/permissions`) & `p-8` squeeze text & trigger mobile viewport expansion. | `apps/web/src/app/privacy/page.tsx:6,34-35,111-112,246,254,269-270,340`; `apps/web/src/app/data-deletion/page.tsx:23,106-107`; `apps/web/src/app/terms/page.tsx:6`; `apps/web/src/app/refund-cancellation/page.tsx:6` (`p-8`, non-breaking long URLs, `min-w-full` wide tables inside flex `body` without `min-w-0`/`overflow-x-clip`). |
| **MUA-11** | Post Detail `TargetCard` & Overlays (`/[workspaceId]/publishing/[postId]`) | `360x740`, `390x844` | **DEGRADES** | Account names inside `TargetCard` crush to `clientW: 32px` (`scrollW: 234` for LinkedIn) and `clientW: 51px` (`scrollW: 184` for Instagram) on `360x740` (`62–81px` on `390x844`) beside `shrink-0` `PlatformBadge` + status pill. Schedule/Reschedule rows use `flex items-center gap-1` without `flex-wrap`. `isDeleting`/`isPublishing`/`isReconciling` use `absolute inset-0` overlays without `overflow-y-auto`, risking vertical clipping inside short `TargetCard`s (`UNKNOWN`). | `apps/web/src/app/[workspaceId]/publishing/[postId]/page.tsx:822-855,1032-1093,1146,1185,1207`. |
| **MUA-12** | Modals Without Viewport/Keyboard Scroll Bounds (`clients`, `billing`) | `360x740`, `390x844` | **DEGRADES** | `clients` New/Edit modal (`37-clients-create-modal-REAL__360x740.png`) measures `482px` tall (`overflowY: visible`); `billing` Cancel modal has `overflowY: visible`. On `667px` phones or when soft keyboard (~`300px`) / error / Founding warning renders, centered flex card exceeds remaining viewport height with no internal scrolling. | `apps/web/src/app/[workspaceId]/clients/page.tsx:434-435`; `apps/web/src/app/[workspaceId]/billing/page.tsx:680-685` (`flex items-center justify-center p-4` around panel lacking `max-h-[90dvh] overflow-y-auto`). |
| **MUA-13** | Account Discovery (`/[workspaceId]/accounts/discovery`) | `360x740`, `390x844` | **DEGRADES** | `21-discovery-populated__360x740.png`: profile titles truncate severely (`scrollW:435, clientW:154` -> `"Agency Os Business P..."`) due to cumulative `p-8` + `p-5` + `w-12` avatar + `mr-4`s; footer `"3 of 3\nselected"` wraps vertically next to `"Cancel"` & `"Connect Accounts"`. | `apps/web/src/app/[workspaceId]/accounts/discovery/discovery-client.tsx:105,118,146,157`. |
| **MUA-14** | Workspace & Auth Outer Padding (`p-8`) | `360x740`, `390x844`, `768x1024` | **DEGRADES** | Uniform `p-8` (`64px` left+right) consumes ~`18%` of `360px` phone width and ~`12.5%` of the `512px` tablet content area before inner card padding (`p-6`), leaving `248px` (`216px` in nested cards). | `accounts/page.tsx:214`, `discovery-client.tsx:105`, `publishing/page.tsx:74`, `publishing/new/page.tsx:79`, `publishing/[postId]/page.tsx:217`, `analytics/page.tsx:191`, `analytics/[accountId]/page.tsx:165`, `billing/page.tsx:227`, `dashboard/page.tsx:68`, `p-6 md:p-8` in `team/page.tsx:306` & `clients/page.tsx:244`. |
| **MUA-15** | Shell Header/Sidebar Truncation & Analytics Row Density (`DashboardShell`, `analytics`) | `360x740`, `390x844`, `768x1024` | **DEGRADES** | Mobile top bar truncates workspace name (`scrollW:289, clientW:277`) and uses asymmetric `w-6` spacer opposite `w-8` menu button. Sidebar workspace switcher (`scrollW:233, clientW:186`) & email (`scrollW:214, clientW:199`) clip cleanly. Analytics row has `min-w-[240px]` (`L551`), forcing `max-w-[200px]` truncation (`L558`: `scrollW:250, clientW:200`) and leaving the row `<Link>` chevron orphaned in a bottom row (`L612-619`). | `dashboard-shell.tsx:248,326,356,359`; `apps/web/src/app/[workspaceId]/analytics/page.tsx:551,558,612-619`. |
| **MUA-16** | Account Settings Card Header Icons Crushed (`/[workspaceId]/settings`) | `360x740`, `390x844` | **DEGRADES** | `39-settings-populated__360x740.png`: `<Lock className="w-5 h-5 text-blue-600" />` shrinks to ~`8px` width beside wrapped 4-line subtitle (same pattern on `<Shield>` and `<Palette>`). | `apps/web/src/app/[workspaceId]/settings/page.tsx:244,363,486` (`<Lock>` / `<Shield>` / `<Palette>` inside flex row without `shrink-0`). |
| **MUA-17** | Sub-12px Micro-Typography (`text-[10px]`, `text-[11px]`) | All 4 viewports | **DEGRADES** | Hard-to-read `10px`/`11px` text measured on Billing (`"2 months free"`, `"First 50 Only"`, `"PAID"` `10px`; `"GST inclusive (18%)"` `11px`), Publishing Detail (`"Separate multiple tags with commas."` `10px`), AccountCard (`"Reconnect account..."` & `"Grant Publishing Access"` `10px`), Analytics (`"Active"` / `"Reauth Required"` `11px`). | `billing/page.tsx:481,522,545,654`; `publishing/[postId]/page.tsx:986`; `account-card.tsx:300,309`; `analytics/page.tsx:569`. |
| **MUA-18** | AccountCard Badge Wrap & Alignment (`account-card.tsx`) | `360x740`, `390x844` | **COSMETIC** | `15-accounts-1connected-4btns__360x740.png`: `Client: Chai & Roasters India` badge wraps across 2 lines inside a bordered pill next to `Instagram •`; `Publishing: Enabled` aligns right while `Connected`/`Disconnect` align left on phones. | `apps/web/src/components/account-card.tsx:100,107,150,287` (non-wrapping flex row + mismatched `items-end`). |
| **MUA-19** | Account Analytics Hero Wrap & Fixed `400px` Chart (`/[workspaceId]/analytics/[accountId]`) | `360x740`, `390x844` | **COSMETIC** | `29-analytics-account-detail__360x740.png`: `text-3xl` account name wraps to 3 tall lines next to provider icon; status pill wraps `"Reconnection Required"` into 2 lines; chart uses fixed `h-[400px]` even on compact mobile screens. | `apps/web/src/app/[workspaceId]/analytics/[accountId]/page.tsx:186,191,198,355`. |
| **MUA-20** | Billing Active Banner Header Wrap (`/[workspaceId]/billing`) | `360x740` | **COSMETIC** | `31-billing-active__360x740.png`: plan title, `ACTIVE`, and `Founding Rate Locked` sit in a non-wrapping `flex items-center gap-2` row forcing `"Agency (Founding 50)"` into 3 stacked words. | `apps/web/src/app/[workspaceId]/billing/page.tsx:314` (missing `flex-wrap`). |
| **MUA-21** | Landing Page Mobile Hero Height & Sticky Bar Density (`/`) | `360x740`, `390x844` | **COSMETIC** | `01-landing__360x740.png`: hero H1 `text-4xl` wraps 7 lines under `py-20`, pushing primary CTAs near the bottom of initial `740px` fold; `0px` horizontal overflow. | `apps/web/src/app/page.tsx:25,57,59`. |

---

## 4. Root-Cause Groups

Fixing shared layout primitives first resolves the majority of mobile and tablet failures across all pages:

1. **RC-1: App Shell, Viewport Containment & Tablet Breakpoint** (`MUA-01`, `MUA-04`, `MUA-14`, `MUA-15`)
   - *Files:* `apps/web/src/components/dashboard-shell.tsx`, `apps/web/src/app/layout.tsx`
   - *Mechanism:* Dual `overflow-hidden` on `DashboardShell` traps wide content invisibly; fixed `w-64` sidebar kicks in too early at `md:` (`768px`), leaving only `512px` for workspace views; root `<body className="min-h-full flex flex-col">` lacks `overflow-x-clip`. Collapsing the sidebar to the mobile drawer below `lg:` (`1024px`) — or narrowing it at `md:` — while changing outer horizontal clipping to `overflow-x-clip` / `min-w-0` containment immediately unblocks `768x1024` tablets across Publishing Detail, Billing, Team, and Accounts.

2. **RC-2: Non-Wrapping Flex Button/Form Rows & Unbounded Side-by-Side Columns** (`MUA-02`, `MUA-04`, `MUA-06`, `MUA-07`, `MUA-11`, `MUA-13`, `MUA-18`, `MUA-20`)
   - *Files:* `accounts/page.tsx`, `dashboard/page.tsx`, `publishing/page.tsx`, `publishing/[postId]/page.tsx`, `discovery-client.tsx`, `account-card.tsx`, `billing/page.tsx`
   - *Mechanism:* Bare `flex` containers without `flex-wrap`, `flex-col sm:flex-row`, or `min-w-0` (`accounts` Connect buttons, `dashboard` resend form, `publishing` title+badges row, `publishing/[postId]` `flex-1` beside `md:w-96` + `TargetCard` header + schedule rows, `discovery` footer).

3. **RC-3: Wide Tables Without Scroll Wrappers or Mobile Card Layouts** (`MUA-03`, `MUA-05`, `MUA-10`)
   - *Files:* `billing/page.tsx`, `team/page.tsx`, `privacy/page.tsx`, `data-deletion/page.tsx`, `terms/page.tsx`, `refund-cancellation/page.tsx`
   - *Mechanism:* `billing` places `min-w-full` directly inside `overflow-hidden`; `team` combines `whitespace-nowrap` cells + wide `<select>` controls forcing `907px`/`1171px` document width; legal pages combine `p-8` card padding with unbreakable URLs and multi-column tables.

4. **RC-4: Touch Target Sizing (`< 44px`)** (`MUA-09`)
   - *Files:* `components/ui/button.tsx`, `dashboard-shell.tsx`, inline icon/text buttons across 12 pages
   - *Mechanism:* Base `Button` heights (`h-8` = `32px`, `sm: h-7` = `28px`, `xs: h-6` = `24px`), `32x32` menu button, `36px` sidebar links, `20–28px` icon buttons (`X`, `Trash2`, `ArrowLeft`), `16x16` checkboxes without expanded touch area. Using responsive `min-h-11 sm:min-h-0` (or `<md:` touch-target utilities) heals all `<Button>` call sites on phones while preserving desktop pixel geometry.

5. **RC-5: Form Input Font-Size (`< 16px`) & Sub-12px Copy** (`MUA-08`, `MUA-17`)
   - *Files:* Auth pages, `dashboard/page.tsx`, `analytics/page.tsx`, `team/page.tsx`, `clients/page.tsx`, `settings/page.tsx`, `publishing/new/page.tsx`, `publishing/[postId]/page.tsx`, `account-card.tsx`, `data-deletion/page.tsx`, `billing/page.tsx`
   - *Mechanism:* `text-xs`, `text-sm`, and `sm:text-sm` (`sm:` = `640px`, catching portrait iPads) trigger iOS Safari auto-zoom; `text-[10px]`/`text-[11px]` degrade readability. Switching form inputs/selects/textareas to `text-base lg:text-sm` eliminates zoom on phones and `768px` touch tablets while keeping compact `14px` inputs at `>=1024px`.

6. **RC-6: Modal Scroll Containment, Outer Padding Rhythm & Visual Polish** (`MUA-12`, `MUA-14`, `MUA-16`, `MUA-19`, `MUA-21`)
   - *Files:* `clients/page.tsx`, `billing/page.tsx`, `publishing/[postId]/page.tsx` overlays, `settings/page.tsx`, `analytics/[accountId]/page.tsx`, `page.tsx`, workspace pages (`p-4 sm:p-6 md:p-8`).

---

## 5. Ordered PR Plan (Fix Phase)

### Mandatory Constraints for Every Fix PR
- **Scope discipline:** Responsiveness, overflow, touch target, and mobile UX defects **only**. No visual redesign, no rebranding, no new dependencies; stay strictly within existing Tailwind + shadcn/Base-UI tokens and patterns.
- **Desktop preservation:** `1440x900` desktop layout and behavior must not regress (`0px` overflow, identical visual hierarchy/sizing via responsive prefixes where needed).
- **Next.js 16 rule:** Per `apps/web/AGENTS.md`, read relevant guides in `apps/web/node_modules/next/dist/docs/` before writing any code in `apps/web`.
- **Fresh verification:** After every PR, run `pnpm --filter @agency-os/web test`, `pnpm turbo run lint typecheck build`, and Playwright headless verification against the `next start` build at `360x740`, `390x844`, `768x1024`, and `1440x900`.

---

### PR 1 — `fix/mobile-shell-and-accounts-wrap` *(Urgent Production Blocker Fix)*
- **Root causes fixed:** `RC-1` (`MUA-01`, `MUA-04` shell half, `MUA-15` shell header/close), `RC-2` (`MUA-02`, `MUA-07`).
- **Scope:**
  1. `dashboard-shell.tsx`: Collapse sidebar into drawer below `lg:` (`1024px` instead of `md:` `768px`) so portrait tablets get full width; replace `overflow-hidden` clip trap with `overflow-x-clip` / `min-w-0` safety + `min-h-dvh lg:h-screen`; enlarge hamburger button to `min-h-11 min-w-11` (`44x44`), balance mobile header spacer (`w-11`), add explicit drawer Close (`X`) `44x44` button + `Escape` key dismissal.
  2. `accounts/page.tsx`: Add `flex-wrap` to Connect button groups in both populated header (`L226-228` -> `items-start sm:items-end`, `flex-wrap`) and empty state (`L398-399` -> `flex-wrap justify-center`), using full-width/2-up friendly wrapping on `360px` so all 4 buttons (YouTube, LinkedIn, Facebook, Instagram) are visible and clickable.
  3. `dashboard/page.tsx`: Wrap unverified resend form (`L84`: `flex flex-col sm:flex-row sm:items-center gap-2` + `w-full sm:w-auto` input) so button stays inside amber box.
- **Files touched:**
  - `apps/web/src/components/dashboard-shell.tsx` (+ `.spec.tsx`)
  - `apps/web/src/app/[workspaceId]/accounts/page.tsx` (+ `.spec.tsx`)
  - `apps/web/src/app/dashboard/page.tsx` (+ `.spec.tsx`)
- **Estimated diff size:** ~90–140 lines.
- **Verification:** Re-render `/ws-1/accounts` (0, 1, and 4 connected accounts), `/dashboard` (unverified), `/ws-1/analytics` (closed & open mobile drawer) at `360x740`, `390x844`, `768x1024`, and `1440x900`. Confirm all 4 Connect buttons visible inside viewport, `0` clipped controls, drawer closes via `X` / backdrop / `Escape`, and `1440x900` desktop sidebar unchanged.

---

### PR 2 — `fix/mobile-tables-billing-team-legal` *(Blocked Data Tables & Legal Overflow)*
- **Root causes fixed:** `RC-3` (`MUA-03`, `MUA-05`, `MUA-10`) + root `body` `overflow-x-clip`.
- **Scope:**
  1. `billing/page.tsx`: Add `overflow-x-auto` wrapper inside `Invoice History` card (replacing direct `overflow-hidden` table crop) **and** render a clean `<md:` stacked invoice card list (`md:hidden` cards / `hidden md:block` table) so invoice number, date, plan, `₹` total, `PAID` status, and `"Download PDF"` tap cleanly with zero horizontal scroll on phones/tablets.
  2. `team/page.tsx`: Render `<md:` stacked member cards and pending invitation cards (`md:hidden`) alongside existing desktop tables (`hidden md:block`) so `Member`, `Role` selector, `Client Scope` selector, `Remove`, `Resend`, and `Revoke` sit cleanly within `360px`–`768px` with zero `907px`/`1171px` zoom blowup.
  3. Legal pages (`privacy/page.tsx`, `data-deletion/page.tsx`, `terms/page.tsx`, `refund-cancellation/page.tsx`) + `layout.tsx`: Use `p-4 sm:p-8 lg:p-12` on card containers, add `break-words` / `break-all` on inline URLs/codes, constrain table wrappers with `w-full overflow-x-auto`, and add `overflow-x-clip` on root `<body>` wrapper.
- **Files touched:**
  - `apps/web/src/app/[workspaceId]/billing/page.tsx` (+ `.spec.tsx`)
  - `apps/web/src/app/[workspaceId]/team/page.tsx` (+ `.spec.tsx`)
  - `apps/web/src/app/privacy/page.tsx`, `data-deletion/page.tsx`, `terms/page.tsx`, `refund-cancellation/page.tsx`, `layout.tsx`
- **Estimated diff size:** ~180–240 lines.
- **Verification:** Re-render `/ws-1/billing` (active + trial), `/ws-1/team` (populated with `CLIENT_APPROVER` + invitations, and 1-member), `/privacy`, `/terms`, `/refund-cancellation`, `/data-deletion` across all 4 viewports. Confirm `docSw === innerWidth` (`360`/`390`/`768`), `Download PDF` and Team role/remove/revoke controls accessible, and `1440x900` desktop tables preserved identically.

---

### PR 3 — `fix/mobile-publishing-and-discovery-layouts` *(Publishing, Post Detail, Discovery & AccountCard)*
- **Root causes fixed:** `RC-2` (`MUA-04` page half, `MUA-06`, `MUA-11`, `MUA-13`, `MUA-18`).
- **Scope:**
  1. `publishing/page.tsx`: Switch list item header row (`L146-151`) to `flex flex-col sm:flex-row sm:items-center justify-between gap-2` with `line-clamp-2 sm:truncate` title so post titles remain readable above wrapped badges on phones.
  2. `publishing/[postId]/page.tsx`: Switch outer layout (`L217,280`) to `flex flex-col lg:flex-row gap-6 lg:gap-8`, add `min-w-0` to `flex-1` column, use `lg:w-96` instead of `md:w-96`; wrap `TargetCard` header (`L822-855`) gracefully so account name gets full card width; add `flex-wrap` to `schedule`/`reschedule`/`unschedule` action rows (`L1032,1061`); add `overflow-y-auto` to `isDeleting`/`isPublishing`/`isReconciling` overlays (`L1150,1185,1207`).
  3. `accounts/discovery/discovery-client.tsx`: Reduce mobile outer/row padding (`p-4 sm:p-8`, list item `p-3 sm:p-5`), allow 2-line wrapping (`line-clamp-2`) on long profile names, and stack footer cleanly on `<sm:` (`flex-col sm:flex-row gap-3 sm:items-center justify-between`).
  4. `components/account-card.tsx`: Allow client badge pill (`L100-119`) to wrap cleanly (`flex-wrap`, `max-w-full`), align capability/disconnect block consistently (`items-start sm:items-end` on lines `161,213,246,287`).
- **Files touched:**
  - `apps/web/src/app/[workspaceId]/publishing/page.tsx` (+ `.spec.tsx`)
  - `apps/web/src/app/[workspaceId]/publishing/[postId]/page.tsx` (+ `.spec.tsx`)
  - `apps/web/src/app/[workspaceId]/accounts/discovery/discovery-client.tsx` (+ `.spec.tsx`)
  - `apps/web/src/components/account-card.tsx` (+ `.spec.tsx`)
- **Estimated diff size:** ~140–200 lines.
- **Verification:** Re-render `/ws-1/publishing` (populated with multi-badge rows), `/ws-1/publishing/post-1` (`FAILED`, `PUBLISHED`, `DRAFT`, `SCHEDULED`, `UNKNOWN` reconcile + `PENDING` approval), `/ws-1/accounts/discovery?id=disc-1`, `/ws-1/accounts` across all 4 viewports. Confirm `0` clipped controls on `768x1024`, readable titles/account names on `360x740`, and preserved 2-col layout at `1440x900`.

---

### PR 4 — `fix/mobile-touch-targets-and-ios-inputs` *(Systemic >=44px Tap Targets & >=16px Inputs)*
- **Root causes fixed:** `RC-4` (`MUA-09`), `RC-5` (`MUA-08`, `MUA-17`).
- **Scope:**
  1. `components/ui/button.tsx`: Enforce touch-safe minimum heights below `md:` (or `pointer: coarse`) — e.g. `default: "min-h-11 sm:min-h-0 h-auto sm:h-8 py-2 sm:py-0"`, `sm: "min-h-10 sm:min-h-0 sm:h-7 ..."`, `icon: "size-11 sm:size-8"` — keeping desktop sizes untouched while lifting all `<Button>`s to accessible mobile touch dimensions.
  2. `dashboard-shell.tsx`: Raise nav links (`L302`), workspace dropdown items (`L270`), and `Sign out` (`L333`) to `min-h-11` (`py-2.5` + `min-h-[44px]`).
  3. Inline controls outside `Button`: Add `min-h-11 min-w-11` / `p-2.5` tap padding on `team` Remove (`26x26` -> `44x44`), `clients` modal close `X`, `media-uploader` remove `X`, `publishing` `ArrowLeft` back link, `settings` `Revoke` & Color picker, `analytics` row chevron link; enlarge label touch wrapper on `signup` consent checkboxes and header/card links on `page.tsx`/`dashboard/page.tsx`.
  4. Inputs & micro-copy: Standardize `<input>`, `<select>`, `<textarea>` to `text-base lg:text-sm` (`16px` across phones `360/390` and portrait iPads `768` so iOS Safari never auto-zooms), and replace `text-[10px]`/`text-[11px]` with `text-xs` (`12px`) across Billing, Publishing Detail, Analytics, and AccountCard.
- **Files touched:**
  - `apps/web/src/components/ui/button.tsx`, `dashboard-shell.tsx`, `account-card.tsx`, `media-uploader.tsx`
  - Auth & legal/dashboard forms: `login/page.tsx`, `signup/page.tsx`, `forgot-password/page.tsx`, `reset-password/page.tsx`, `verify-email/page.tsx`, `accept-invite/page.tsx`, `dashboard/page.tsx`, `data-deletion/page.tsx`
  - Workspace forms/badges: `team/page.tsx`, `clients/page.tsx`, `analytics/page.tsx`, `billing/page.tsx`, `settings/page.tsx`, `publishing/new/page.tsx`, `publishing/[postId]/page.tsx`
- **Estimated diff size:** ~160–220 lines.
- **Verification:** Run Playwright audit assertion checking `smallFontInputsCount === 0` (`<16px`) and `tinyTexts.length === 0` (`<12px`) at `360x740`, `390x844`, `768x1024`, confirm non-inline interactive buttons/inputs meet `>=44px` on phones, and verify desktop (`1440x900`) button/input geometry unchanged.

---

### PR 5 — `fix/mobile-modals-padding-and-polish` *(Modal Scroll Containment, Padding & Visual Polish)*
- **Root causes fixed:** `RC-6` (`MUA-12`, `MUA-14`, `MUA-16`, `MUA-19`, `MUA-20`, `MUA-21`).
- **Scope:**
  1. Modal scroll safety: Add `max-h-[90dvh] overflow-y-auto` on dialog panels in `clients/page.tsx:435` and `billing/page.tsx:685` (and `items-end sm:items-center` or `my-auto` flex overflow safety so keyboard open never traps top/bottom of modal).
  2. Responsive page container padding: Update `p-8` / `p-6` page shells to `p-4 sm:p-6 md:p-8` across `dashboard`, `accounts`, `publishing`, `publishing/new`, `publishing/[postId]`, `analytics`, `analytics/[accountId]`, `billing`, `clients`, `team`, `settings`.
  3. Component polish: Add `shrink-0` to `<Shield>`, `<Lock>`, `<Palette>` in `settings/page.tsx:244,363,486`; replace `min-w-[240px]` with `min-w-0 sm:min-w-[240px]` and make entire row or top-right chevron intuitive in `analytics/page.tsx:551,612`; wrap `billing` ACTIVE header badges (`billing/page.tsx:314` `flex-wrap`); scale `analytics/[accountId]/page.tsx:191,355` (`text-xl sm:text-3xl`, `h-[280px] sm:h-[400px]`); tighten landing mobile hero (`page.tsx:57,59`: `py-12 sm:py-24`, `text-3xl sm:text-5xl lg:text-6xl`).
- **Files touched:**
  - `apps/web/src/app/[workspaceId]/clients/page.tsx`, `billing/page.tsx`, `settings/page.tsx`, `analytics/page.tsx`, `analytics/[accountId]/page.tsx`, `accounts/page.tsx`, `publishing/page.tsx`, `publishing/new/page.tsx`, `publishing/[postId]/page.tsx`, `apps/web/src/app/dashboard/page.tsx`, `apps/web/src/app/page.tsx`.
- **Estimated diff size:** ~100–150 lines.
- **Verification:** Re-run full 40-scenario × 4-viewport Playwright visual + DOM audit (including open Clients Create modal, Billing Cancel modal, Settings icons, Analytics & Landing `360x740`, `390x844`, `768x1024`, `1440x900`) and full unit/lint/typecheck/build suite.
