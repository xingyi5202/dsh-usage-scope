# Billing Holiday Calendar

## Pricing rules and evidence

Classify Beijing dates with a fixed UTC+8 offset. Saturdays and Sundays always use off-peak pricing. Next, statutory Chinese public holidays in the bundled annual calendar use off-peak pricing all day. Other Mondays through Fridays use peak pricing only during configured `peakHours`. A weekend makeup workday remains off-peak.

The billing row shows the date type and current pricing period: weekday peak, weekday off-peak, weekend off-peak, or the named holiday with off-peak status. The label precedence is statutory holiday, weekend, then weekday; a weekend within a holiday span shows the holiday name, while a weekend makeup workday remains a weekend. The English interface uses localized English labels and holiday names.

On 2026-09-19, DeepSeek's API usage page showed a note that weekend makeup workdays and statutory Chinese public holidays use off-peak pricing all day. The accessible public record is an [IT Home report published that day](https://www.ithome.com/0/100/4494.htm), which quotes that note. As of 2026-09-29, no stable public URL for that specific notice hosted by DeepSeek had been found. DeepSeek's [official price table](https://api-docs.deepseek.com/zh-cn/quick_start/pricing/) defines weekday peak pricing as 09:00–12:00 and 14:00–18:00 Beijing time; other times are off-peak.

Checked again on 2026-11-29, that official price table explicitly excludes statutory public holidays from Monday–Friday peak periods and includes weekends and holidays in all-day off-peak pricing. The plugin's existing treatment of weekend makeup workdays follows the calendar weekday/weekend distinction; it does not move those Saturdays or Sundays into weekday peak periods.

## 2026 sources and date ranges

`lib/billing-calendar/2026.js` records the seven complete holiday spans published in the State Council General Office notice, “Notice on the Arrangement of Certain Public Holidays in 2026” (original title: `国务院办公厅关于2026年部分节假日安排的通知`; document number `国办发明电〔2025〕7号`; issued 2025-11-04). Dates were checked against the [State Council notice republished by the Beijing Municipal Government](https://www.beijing.gov.cn/zhengce/zhengcefagui/202511/t20251104_4258873.html): New Year's Day, January 1–3; Spring Festival, February 15–23; Qingming Festival, April 4–6; Labour Day, May 1–5; Dragon Boat Festival, June 19–21; Mid-Autumn Festival, September 25–27; and National Day, October 1–7.

The calendar retains weekend dates within every full holiday span. Weekend makeup workdays such as September 20 and October 10 are not included in holiday data; the fixed weekend rule classifies them as off-peak.

## 2027 sources and date ranges

`lib/billing-calendar/2027.js` records the seven complete holiday spans in the State Council General Office notice, “Notice on the Arrangement of Certain Public Holidays in 2027” (original title: `国务院办公厅关于2027年部分节假日安排的通知`; document number `国办发明电〔2026〕10号`; issued 2026-11-05). Its metadata points to the [full notice republished by the Gansu Government Service portal on 2026-11-09](https://zwfw.gansu.gov.cn/longxi/sbqd/sbggdt/art/2026/art_79654255fcb34ea1be562ed94b1a8539.html). Dates were cross-checked against the [People's Daily full notice published on 2026-11-06](https://paper.people.com.cn/rmrb/pc/content/202611/06/content_30189674.html).

| Holiday | Beijing date span |
| --- | --- |
| New Year's Day | January 1–3 |
| Spring Festival | February 5–13 |
| Qingming Festival | April 3–5 |
| Labour Day | May 1–5 |
| Dragon Boat Festival | June 9 |
| Mid-Autumn Festival | September 15 |
| National Day | October 1–7 |

The five makeup workdays are January 31, February 14, May 8, September 26, and October 9. All are weekends, remain outside holiday spans, and retain all-day off-peak pricing under the fixed weekend rule.

## Supported years and fallback

The bundled statutory-holiday calendars cover 2026 and 2027. For other years, use Beijing weekend status and `peakHours`. Do not treat an unknown weekday as a holiday or predict future schedules.

## Annual maintenance

Before adding a year, check the State Council General Office notice for that year. Add `lib/billing-calendar/<year>.js` with only that year's source and complete holiday spans, then register the file in `lib/billing-calendar/index.js`. Do not add weekend makeup workdays to holiday spans, runtime network lookup, or lunar-calendar calculations.

After updating an annual calendar, run the full test suite and required syntax and diff checks. If the projection view changes, update the corresponding schema, client consumer, and `stateVersion`. A new calendar can also change the classification of already-persisted events when a user installs it later; increment `stateVersion` so those totals are refolded. The 2027 calendar advances the projection from version `8` to `9` without changing state or wire shapes.
