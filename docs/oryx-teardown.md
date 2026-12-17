# Oryx Neuro: product teardown

Source: the public site at https://oryxneuro.com (home, `/pages/science`, `/pages/about`, `/pages/optometrist`, `/products.json`, `/.well-known/ucp`), read on 2026-12-17. Everything below comes from those pages unless marked **Inference**. The training app itself sits behind a paid account and was not accessed.

## 1. What the product is

- **Offer:** brain-based "perceptual learning" training that aims to improve **near vision** (presbyopia, age 40+) and reduce reliance on reading glasses.
- **Company:** "Oryx by Sharp Vision Inc." The science is from Prof. Uri Polat's lab (Polat, Lev, Yehezkel and others, 2012–2022).
- **Format:** 30–40 daily sessions of up to 10 minutes each, then one 10-minute maintenance session a week.
- **Devices:** supported iPads, Android tablets and Mac laptops. Phones and Windows are **not** supported. **Inference:** the app needs a known, large screen at a fixed viewing distance so it can size stimuli precisely.
- **Claims:** 94% improved after 30+ sessions; an average gain of 2.5–3 ETDRS lines; effects lasted 10–15 years with light upkeep (n=19, unpublished company data). Users aged 40–55 with ADD ≤ +1.75 "may eliminate" reading glasses.

## 2. Business model and pricing

| Item | Detail |
|---|---|
| Single SKU | "Oryx 1 Year Training & Vision Evaluation Kit": **$1,299** list, $1,049 holiday price |
| Included | 12 months of access, a personalized program reviewed by an optometry team, a printed **Evaluation Kit** (near charts mailed in an envelope) and support |
| Renewal | $200/year or $20/month |
| Financing | Affirm "pay over time" |
| Guarantee | Refund if there is no gain of at least 1 chart row. Conditions: age 40–70, ADD ≥ +0.75, a prescription from the last 6 months uploaded within 7 days, a baseline taken with the kit within 7 days, all sessions and a final test done within 90 days, and no account sharing |
| B2B channel | Optometrist "Founding Partner Program": clinics resell Oryx as a premium service (target: contact-lens wearers, new reading-glasses users, post-LASIK patients) |
| Lead capture | A waitlist form (name, email, age band, recent Rx yes/no, US state, ZIP) and an optometrist demo form, both posted to Zapier webhooks |

## 3. User flow

1. Buy (Shopify checkout). The account is created automatically.
2. Activate the account, answer a vision questionnaire and upload a prescription.
3. The optometry team reviews the case and personalizes the program.
4. Take a baseline near-acuity test with the printed kit.
5. Do 30–40 adaptive sessions. Difficulty adjusts to performance in real time.
6. Take a final test with the kit, then move to weekly maintenance.

## 4. Mechanism (from the cited research)

The site names three mechanisms: higher **sampling frequency**, faster **processing speed** and stronger **neural connectivity** (less noise). The cited papers show what that means in practice:

- **Polat et al. 2012, *Sci Rep* 2:278**, "Training the brain to overcome the effect of aging on the human eye": presbyopes trained on **Gabor patch detection with collinear flankers (lateral masking)**, with short presentation times. Near acuity improved by about 1.6 lines on average, along with contrast sensitivity and reading speed.
- **Lev et al. 2014, *Sci Rep* 4:7251**: training improved **visual processing speed** (backward masking), and the gains carried over to untrained tasks.
- **Yehezkel et al. 2016, *Sci Rep* 6:25188**: gains depend on the starting acuity.
- **Ben-Haim Sitbon et al. 2022, *Sci Rep* 12:16458-y**: binocular fusion and basic visual processing.

**Inference: the core training loop**
- Stimuli: Gabor patches at several spatial frequencies and orientations, with collinear flankers at varied target-to-flanker spacing (about 2λ to 12λ).
- Tasks: contrast detection (2-alternative forced choice), shown for shorter and shorter durations. A backward-masking task trains speed.
- Adaptive staircases (for example, 3-down/1-up) track thresholds. Level-ups across sessions change spatial frequency, spacing and duration.
- Near-acuity testing (ETDRS / logMAR) brackets the program. Oryx does this on paper.

## 5. Tech stack seen on the marketing site

- **Shopify** storefront on the Dawn 16 theme, with custom `section-oryx-*` sections. It exposes the Shopify Universal Commerce Protocol (`/.well-known/ucp`, MCP transport).
- Analytics and marketing: Google Tag Manager and GA4, Microsoft Clarity, Klaviyo (email).
- Forms go to Zapier webhooks. Videos are hosted on YouTube and Vimeo.
- Fonts: ABC Diatype Extended and ABC Favorit (commercial, licensed).
- The training app's host is not linked from the public site.

## 6. What to build to match it (the prototype in `/trainer`)

| Oryx capability | Prototype equivalent |
|---|---|
| Device and distance setup | Credit-card screen calibration plus a viewing-distance setting; stimuli sized in degrees of visual angle |
| Questionnaire and Rx | Onboarding: age, ADD, prescription date |
| Evaluation Kit (paper) | On-screen tumbling-E near-acuity test (logMAR) at baseline, every 10 sessions and at the end |
| Adaptive perceptual training | Task 1: collinear-flanker Gabor contrast detection (2-interval forced choice, 3-down/1-up). Task 2: backward-masking orientation speed task |
| 30–40 sessions, 10 minutes each | Program of 40 sessions, capped at 10 minutes, then a weekly-maintenance mode |
| Progress tracking | Dashboard with threshold trends, acuity change and CSV export |
| Clinician review, payments, accounts | Not built (out of scope). This needs a backend, auth and a care-team portal |

> The prototype is an original implementation of methods from published research. It uses none of Oryx's code, branding, text, fonts or images. It is not a medical device and makes no clinical claims.
