// Original, finite starter series. These articles contain no live prices,
// forecasts, invented experts, rankings or account-specific recommendations.
const posts = [
  {
    slug: "forex-pips-points-and-pip-value",
    title: "Pips, points and pip value: read the units first",
    category: "Forex basics", tags: ["forex", "pips", "calculators"],
    shortDescription: "Understand the units behind a forex price change, then check a worked pip-value example against the symbol specification.",
    content: `<p>A price change is easier to interpret when its unit is clear. A pip, a platform point and a cash profit or loss describe different things. Writing those units beside a calculation helps prevent a small-looking number from being mistaken for a small financial exposure.</p>
<h2>Separate the price step from the cash value</h2>
<p>A pip is a quoting convention. For many non-JPY forex pairs it is 0.0001; for many JPY pairs it is 0.01. Those conventions are not a substitute for checking the actual instrument. A point is the platform's quoted price increment. An extra decimal place can mean that several points make one pip. MetaTrader's symbol specification shows the digits and contract settings supplied by the broker.</p>
<p>For a simple forex illustration, assume a contract of 100,000 base-currency units per lot, a volume of 0.10 lot and a pip size of 0.0001. The exposure is 10,000 base-currency units. Multiplying that exposure by the pip size gives 1 unit of the quote currency per pip. If the account uses a different currency, a conversion is still needed.</p>
<h2>Keep the assumptions beside the example</h2>
<p>Suppose the example pair is EUR/USD and the account currency is USD. Under those assumptions, a 15-pip change corresponds to USD 15 before trading costs. The direction of the position determines whether the change is favourable. A different lot size, contract or account currency changes the result. This arithmetic does not establish the conditions of any particular trading account.</p>
<p>The same shortcut should not be copied into a gold, index or cryptocurrency calculation. Those symbols can have different contract sizes and tick-value rules. Use their specifications and the account's own trade preview rather than assuming that a familiar forex convention applies.</p>
<h2>A quick unit check</h2>
<ul><li>Write the symbol and account currency.</li><li>Confirm the contract size and the volume unit.</li><li>Distinguish one platform point from one pip.</li><li>Label the currency of the calculated value.</li><li>Keep spread, commission, financing and conversion effects separate from the price-change example.</li></ul>
<p>The <a href="/currency-calculator">BDFX forex calculator</a> can help you work through its stated assumptions. Compare its inputs with the current platform specification before relying on a result. If two figures disagree, inspect the units and conversion first.</p>
<p>This is an educational calculation, not a prediction or a recommendation to trade.</p>
<h2>Further reading</h2><p><a href="https://www.metatrader5.com/en/terminal/help/trading/market_watch">MetaQuotes: Market Watch and symbol specifications</a></p>`,
  },
  {
    slug: "margin-and-leverage-explained",
    title: "Margin and leverage: read the trading requirement",
    category: "Risk and account basics", tags: ["margin", "leverage", "risk"],
    shortDescription: "Distinguish required margin from position exposure and maximum loss, using a simple leverage example with explicit assumptions.",
    content: `<p>Margin answers a funding question: how much money is required to support a position under the account's current rules? It does not answer how much that position can lose. Treating margin as a loss limit is a common way to misunderstand leveraged exposure.</p>
<h2>Start with exposure</h2>
<p>Consider an illustrative position with a notional exposure of USD 1,000. If a simple 1:50 leverage rule applied, the initial margin calculation would be USD 1,000 divided by 50, or USD 20. This simplified example leaves out currency conversion, instrument-specific requirements, tiered rules and changes in margin rates. The platform's actual requirement takes priority over a general example.</p>
<p>A one-percent change in the value of that USD 1,000 exposure is USD 10 before costs. Changing the leverage setting does not turn the same one-percent price movement into a smaller movement for that unchanged position. Leverage changes the funding relationship; the exposure and price movement still matter.</p>
<h2>Read the account figures together</h2>
<p>Balance, equity, used margin and free margin each describe a different part of the account. A written comparison should name the figure being discussed. A balance snapshot alone can leave out the effect of open positions. A margin figure alone can leave out how close the account is to its current margin thresholds.</p>
<p>Before a practice calculation, record the instrument, contract size, position volume, account currency and the margin requirement displayed by the platform. Then write down what the calculation excludes. This makes it possible to revisit the example later without confusing a teaching assumption with an actual account condition.</p>
<h2>Questions to resolve before using a number</h2>
<ul><li>Is the displayed amount notional exposure, required margin or a cash result?</li><li>Does this symbol use the simple forex margin model or another calculation?</li><li>Are the position and account currencies different?</li><li>Are the relevant margin-call and stop-out conditions documented for the account?</li><li>Have trading costs and a possible change in execution price been considered separately?</li></ul>
<p>Use the <a href="/currency-calculator">forex calculator</a> to explore a stated numerical example and the <a href="/help-centre">Help Centre</a> for account and platform questions. A calculator estimate is not an execution quote or a guarantee that an order will be accepted.</p>
<p>Leveraged products can produce substantial losses. This explanation is educational and does not determine a suitable position size or leverage setting for any person.</p>
<h2>Further reading</h2><p><a href="https://www.metatrader5.com/en/terminal/help/trading/performing_deals">MetaQuotes: executing trades and trade-dialog information</a></p>`,
  },
  {
    slug: "mt5-market-limit-and-stop-orders",
    title: "Market, limit and stop orders in MetaTrader 5",
    category: "MetaTrader 5", tags: ["MT5", "orders", "execution"],
    shortDescription: "Read an MT5 order ticket by separating the requested action, its activation conditions and the eventual execution result.",
    content: `<p>An order ticket records an instruction. A deal records an execution, and a position describes an exposure that remains open. Keeping those words separate makes the trade history easier to read, especially when an instruction is rejected, expires or is only partially filled.</p>
<h2>What the order is asking for</h2>
<p>A market order asks for a transaction under the symbol's available execution rules. A pending order sets conditions for an instruction to activate later. The order types available in MetaTrader 5 depend on the instrument and server configuration; the platform documentation describes the general types, not a promise that every account supports all of them.</p>
<p>A buy limit is normally placed below the current market and a sell limit above it. A buy stop is normally placed above the market and a sell stop below it. These names describe different instructions, not different levels of certainty. Stop-limit instructions add another step: a stop condition activates a limit order, which may then remain unfilled.</p>
<h2>Activation is different from execution</h2>
<p>Writing a level into an order does not guarantee that every transaction will execute at exactly that level. Spread, gaps, available liquidity, execution mode and the symbol's rules can affect the result. Stop Loss and Take Profit are associated exit instructions; they should not be described as guaranteed maximum-loss or guaranteed-profit amounts.</p>
<p>For a practice walkthrough, choose a demo instrument and write down the intended action in plain words before selecting an order type. Record the symbol, side, volume, requested level, expiry and any attached exit levels. Compare that note with the ticket. The goal of the exercise is to catch a mismatch in the instruction, not to predict the next price move.</p>
<h2>Read the result in the history</h2>
<p>After a demo instruction has been processed, compare the order record with any resulting deals and position. Keep the requested price separate from the execution price. If the order was not filled, record its displayed state rather than treating every absence of a position as a connection fault.</p>
<ul><li>Was the selected symbol the intended instrument?</li><li>Was volume entered in lots rather than a cash amount?</li><li>Were minimum distance and expiry rules satisfied?</li><li>Does the record show an execution, a cancellation or a rejection?</li></ul>
<p>Use the <a href="/platform">platform guide</a> for access information and the <a href="/help-centre">Help Centre</a> when an account-specific setting needs clarification. Never share a trading password or OTP in a support message.</p>
<h2>Further reading</h2><p><a href="https://www.metatrader5.com/en/terminal/help/trading/orders">MetaQuotes: order types, execution and fill policies</a></p>`,
  },
  {
    slug: "read-mt5-symbol-specifications",
    title: "Read MT5 symbol specifications before a trade",
    category: "MetaTrader 5", tags: ["MT5", "contracts", "lot sizes"],
    shortDescription: "Use a repeatable checklist to identify contract size, volume rules, trading sessions and other instrument-specific settings.",
    content: `<p>Two symbols can look similar on a chart while representing different trading contracts. Their price format, volume limits, trading sessions or margin calculation can differ. The symbol name is a starting point; its specification is the place to check the instrument's actual settings.</p>
<h2>Open the specification for the exact symbol</h2>
<p>In the desktop MetaTrader 5 Market Watch window, the symbol's context menu provides a Specification view. Check the exact symbol and account rather than relying on a screenshot from another server. MetaQuotes documents the kinds of settings that a broker can supply; the values displayed in your account are the relevant values to inspect.</p>
<p>Begin with the contract size and the volume unit. Next, check the minimum volume, maximum volume and volume step. An illustrative 0.10-lot input only makes sense when the contract and permitted increment are known. Do not assume that the same volume means the same exposure for a currency pair and an index.</p>
<h2>Build a short instrument note</h2>
<p>A useful note can fit on one page. Put the symbol and date at the top, followed by the account currency. Add the contract size, quoting precision and the fields needed for the calculation being performed. Keep values copied from the platform separate from values assumed for an exercise.</p>
<p>Record the trading-session information and the time basis shown by the platform. A market being familiar does not mean that every offered contract trades without breaks. If a symbol is unavailable at a particular time, its schedule and the account's permissions are useful places to check before changing connection settings.</p>
<h2>Keep costs and restrictions visible</h2>
<p>Use the current account terms to check which charges or financing conditions apply. Generic descriptions of spreads, swaps or commissions do not establish the pricing of a specific BDFX account. If a value appears unclear or differs from another page, ask support to clarify the exact symbol and setting.</p>
<ul><li>Record the instrument identifier without including passwords or personal account details.</li><li>State the field being queried and the time it was observed.</li><li>Explain the calculation or platform action that raised the question.</li><li>Avoid posting an unredacted account screenshot publicly.</li></ul>
<p>The <a href="/currency-calculator">calculator</a> is useful for stated forex examples, while the <a href="/help-centre">Help Centre</a> explains how to escalate a platform question. An instrument note helps make that conversation precise; it does not establish that a trade is appropriate.</p>
<h2>Further reading</h2><p><a href="https://www.metatrader5.com/en/terminal/help/trading/market_watch">MetaQuotes: viewing symbol specifications</a></p>`,
  },
  {
    slug: "economic-calendar-time-zones-and-releases",
    title: "Economic calendar times: check the time zone first",
    category: "Market education", tags: ["economic calendar", "time zones", "market data"],
    shortDescription: "Read calendar times, event labels and releases carefully, without treating a forecast or an impact badge as a trading signal.",
    content: `<p>An economic calendar is a schedule of releases and events. It helps identify what information is expected and when it may become available. A calendar label cannot tell you in advance which direction a market will move or what an execution price will be.</p>
<h2>Confirm the time basis</h2>
<p>Start by checking the calendar's displayed time zone. Keep that separate from the time on your device and the time used by a trading server. When daylight-saving rules change in the country publishing a release, the relationship between local release time and another region's clock can change.</p>
<p>For a planning exercise, write the event's displayed date, time and time zone in a note. If a second source uses another zone, convert the complete date and time rather than just adding a number of hours to the clock. Crossing midnight can change the date as well as the hour. An entry with an uncertain or all-day time should not be converted into an invented precise minute.</p>
<h2>Read the label before the number</h2>
<p>Similar event names can refer to different periods, units or versions of a release. Check whether a figure is a level, a percentage change, an annualised measure or a revision. A previous value and a forecast are different kinds of information; neither should be silently treated as the newly released actual value.</p>
<p>When reviewing an event, record the period covered and the publication source. If an official release is available, compare its definitions with the calendar label. Keep any later revision separate from the number first observed. This produces a useful learning record without relying on a screenshot whose context has been lost.</p>
<h2>Keep expectations separate from outcomes</h2>
<p>An impact badge is a calendar provider's classification, not a guaranteed amount of volatility. A difference between a forecast and an actual figure is not, by itself, an instruction to buy or sell. Market expectations, simultaneous information and changing liquidity can make a simple interpretation unreliable.</p>
<ul><li>Check the time zone and complete date.</li><li>Identify the reporting period and unit.</li><li>Distinguish forecasts, previous values and revisions.</li><li>Record the official source when checking a release.</li><li>Keep observations separate from any trading decision.</li></ul>
<p>Open the <a href="/economic-calendar">BDFX economic calendar</a> to review its displayed schedule and the <a href="/education">Education page</a> for related learning tools. Verify an event with the issuing institution when its timing or definition matters. No release time or market forecast is supplied by this article.</p>
<h2>Further reading</h2><p><a href="https://www.metatrader5.com/en/terminal/help/startworking/interface">MetaQuotes: platform windows, news and account tools</a></p>`,
  },
  {
    slug: "mt5-demo-practice-journal",
    title: "Build an MT5 practice journal you can review",
    category: "Trading education", tags: ["demo", "MT5", "learning"],
    shortDescription: "Turn a demo session into a clear learning record by separating the intended instruction, platform result and later review.",
    content: `<p>A practice session becomes more useful when it has a question and a record. Simply watching a demo balance rise or fall can hide mistakes in units, order selection or account navigation. A journal helps distinguish learning how the platform works from making a claim about future performance.</p>
<h2>Choose one operational question</h2>
<p>Keep the exercise narrow. For example, the question might be whether you can locate a symbol specification, distinguish an order from a deal, or find a completed demo transaction in the history. Write that question before starting. A focused exercise is easier to review than a session whose purpose changes with every price movement.</p>
<p>Record the platform version if it matters, the type of practice account and the instrument being examined. Do not put a password, OTP or other secret in the journal. If you use screenshots, crop or redact personal identifiers before storing them in a shared location.</p>
<h2>Separate intention and observation</h2>
<p>Use three columns: intended action, observed result and question for review. In the first column, describe the instruction in ordinary words. In the second, record what the platform actually displayed, including any rejection or cancellation. In the third, note the difference without rewriting the original intention after the outcome is known.</p>
<p>An illustrative entry might say that a volume input was rejected, then record the permitted step shown by the specification. The lesson is an input rule. It should not be converted into a conclusion that a different volume is financially suitable for a live account.</p>
<h2>Review process before performance</h2>
<p>Ask whether the units were labelled, the intended account was selected and the order type matched the written exercise. Use the platform's history to check the result rather than memory alone. Identify one unresolved question to practise or clarify next time.</p>
<p>Demo outcomes do not establish a live execution result or predict future returns. Live trading also involves real financial consequences and conditions that a practice exercise may not reproduce. A journal is a learning aid, not proof that a strategy is safe or profitable.</p>
<ul><li>Write one question for the session.</li><li>Keep the original instruction unchanged.</li><li>Record errors as observations rather than hiding them.</li><li>Review the relevant history or specification.</li><li>Protect account identifiers and credentials.</li></ul>
<p>Use the <a href="/platform">platform guide</a> for setup information and the <a href="/help-centre">Help Centre</a> for navigation questions. The aim is a clearer record of what happened and what remains to be learned.</p>
<h2>Further reading</h2><p><a href="https://www.metatrader5.com/en/terminal/help/startworking/interface">MetaQuotes: platform interface and Toolbox</a></p>`,
  },
  {
    slug: "mt5-history-orders-deals-positions",
    title: "Why one trade can appear several times in MT5 history",
    category: "MetaTrader 5", tags: ["account history","orders","deals"],
    shortDescription: "Trace a demo position from entry to exit and learn which history view answers questions about instructions, fills and remaining volume.",
    content: `<p>You remember opening one demo position and closing it later. When you look in History, you see several rows. Before counting those rows as separate trades, decide what you want to count. MetaTrader 5 records the instruction you sent, the executions that followed and the position those executions affected. Each tells a different part of the story.</p>
<h2>Follow one example</h2>
<p>Imagine your demo history shows an entry for 0.10 lot, followed by exits for 0.04 and 0.06 lot. Write the volumes on three lines. After the first exit, 0.06 lot remains. After the second exit, the remaining volume is zero. In this example you closed one position in two parts. The two exit records are exactly what you would expect to find.</p>
<h2>Choose the view that answers your question</h2>
<p>In the desktop terminal, open History in the Toolbox and choose a date range that covers both the entry and the exits. Use the orders view to review the instructions and their final states. Use the deals view to inspect the volume and price of each execution. Where a group of executions belongs together, the positions view can help you follow the complete position.</p>
<p>If an entry seems to be missing, widen the date range before making a correction to your notes. A position opened on Friday and closed on Monday crosses two calendar weeks. A report beginning on Monday may show the exit without the earlier entry.</p>
<h2>Keep a record you can check again</h2>
<p>For your practice example, write down the symbol, dates, volume and ticket references from the same demo account. Give the total a clear label such as “two exit deals” or “one closed position.” That label lets another reader reproduce your count without guessing what a row represents. If you need help interpreting a display, describe the view and date range in the <a href="/help-centre">BDFX Help Centre</a>.</p>
<p><a href="https://www.metatrader5.com/en/terminal/help/trading/performing_deals">MetaQuotes guide to orders, positions and trading history</a></p>`,
  },
  {
    slug: "mt5-chart-templates-for-a-demo-workspace",
    title: "Save a chart layout you can recognise in MT5",
    category: "MetaTrader 5", tags: ["chart templates","demo account","chart settings"],
    shortDescription: "Build a simple chart template on a demo terminal, apply it to a second chart and check which details still belong to each chart.",
    content: `<p>Suppose you keep two demo charts open and take notes on both. One uses dark candles on a light background, while the other uses a line chart. The difference can make it hard to compare what you wrote with what you see the next day. A named chart template gives you a familiar starting point whenever you open another chart.</p>
<h2>Start with a layout you can explain</h2>
<p>In the desktop terminal, open a demo chart and choose a chart type, a readable background and colours you can distinguish at a glance. For a first exercise, keep the chart simple. If an indicator or an automated program is attached, decide whether it belongs in the template. A template can carry those settings along when you apply it elsewhere.</p>
<p>Open the chart’s context menu and use the option to save a template. Choose a descriptive new name such as Practice Candles Light. Using a new name lets you compare this version with an earlier layout later. In a notebook, record the template name and the two or three visible changes you expect it to make.</p>
<h2>Test the saved template on another chart</h2>
<p>Open a second demo chart. Write its symbol and timeframe at the top of your note, then load your saved template from its chart menu. Compare the candle style and colours with your first chart. Read the symbol and timeframe from the second chart again before taking a screenshot. Similar layouts can make two different instruments look surprisingly alike.</p>
<p>Keep a small reference image alongside the template name. When you revisit the layout, use that image to tell an intentional design change from an accidental one. You can explore more platform topics in <a href="/education">BDFX Education</a>.</p>
<p><a href="https://www.metatrader5.com/en/terminal/help/charts_advanced/templates_profiles">MetaQuotes instructions for templates and profiles</a></p>`,
  },
  {
    slug: "organise-a-demo-watchlist-in-mt5",
    title: "Build a short Market Watch list in MT5",
    category: "MetaTrader 5", tags: ["Market Watch","symbols","platform basics"],
    shortDescription: "Practise finding an exact symbol, arranging a short watchlist and recording enough detail to recognise the same instrument later.",
    content: `<p>A long list of symbols can make a simple platform exercise surprisingly slow. You may remember part of an instrument’s name and still open the wrong chart. A short Market Watch list gives you a manageable set to work with while you learn the desktop terminal. This exercise uses a demo account and needs no orders.</p>
<h2>Choose three symbols for a practice list</h2>
<p>Pick three instruments already available on your demo server. Copy the exact displayed name of each into a note, including any suffix. Next to each name, write one reason for including it in the exercise. For example, you might want to practise finding the symbol’s description or checking which price columns appear in Market Watch.</p>
<p>Open the Symbols dialogue from Market Watch. Search for one of your names, inspect its description and show the matching symbol. Repeat for the remaining two. If two search results look alike, compare the full names before adding either one. Keep the names as the platform displays them so that you can find the same entries later.</p>
<h2>Make the list easy to read</h2>
<p>Use the Market Watch context menu to choose the columns you want for the exercise. Start with the symbol and the bid and ask fields. Read across a single row before moving to the next. You can practise identifying fields without recording rapidly changing prices or drawing conclusions from a single quote.</p>
<p>Finish by opening a chart from one row and matching its displayed symbol to your written note. If they differ, correct the note or the selection before saving a screenshot. A useful practice record is short enough to repeat on another day and precise enough to identify the same instrument. More introductory material is available in <a href="/education">BDFX Education</a>.</p>
<p><a href="https://www.metatrader5.com/en/terminal/help/trading/market_watch">MetaQuotes guide to Market Watch</a></p>`,
  },
  {
    slug: "read-a-finished-candle-in-mt5",
    title: "Read a finished candle with the MT5 Data Window",
    category: "MetaTrader 5",
    tags: ["Data Window","candlesticks","demo account"],
    shortDescription: "Use a demo chart to identify a candle by time, read its four prices and check how much of its range lies outside the body.",
    content: `<p>Two people looking at the same chart can write down different prices for the same candle. One might read the closing price while the other reads the price at the tip of the upper wick. You can settle the question on an MT5 desktop demo chart with the Data Window and a short note.</p>
<h2>Identify one finished candle</h2>
<p>Open a chart for a demo symbol from Market Watch. Choose candlesticks in the Charts menu and select the five-minute timeframe (M5). Pick a candle with several newer candles to its right so that the interval you are studying has finished. Write down the exact symbol and timeframe.</p>
<p>Open the Data Window and move the pointer over your chosen candle. Copy the displayed date and time, then the Open, High, Low and Close values. Move one candle to the right and back again. The timestamp should return to the one in your note. This gives you a way to find the same observation even if someone else uses different chart colours.</p>
<h2>Measure the body and the full range</h2>
<p>Suppose a practice candle opens at 1.08400, reaches a high of 1.08480 and a low of 1.08370, then closes at 1.08420. Its full range is 0.00110, calculated as high minus low. Its body spans 0.00020, the distance between open and close. The remaining 0.00090 lies in the two wicks combined. All three measurements use the same price units as the chart.</p>
<p>Repeat the calculation with the values you copied. Your note can say how far apart the extremes were and where the interval opened and closed. To answer which extreme came first, you would need more detail than these four values provide. For another exercise, see <a href="/education">BDFX Education</a>.</p>
<p><a href="https://www.metatrader5.com/en/terminal/help/charts_analysis/charts">MetaQuotes guide to viewing precise values on a chart</a></p>`,
  },
  {
    "slug": "check-bid-and-ask-price-alerts-in-mt5",
    "title": "Which price set off your MT5 alert?",
    "category": "MetaTrader 5",
    "tags": [
      "price alerts",
      "bid and ask",
      "demo account"
    ],
    "shortDescription": "Use two sample quotes to predict when a desktop MT5 alert will sound, then set up one alert on a demo account.",
    "content": "<p>Imagine you want a sound when the bid for a currency pair rises above 1.08500. You glance at Market Watch, see 1.08504 and wonder why the terminal is quiet. Before changing the alert, check the heading above that number. The bid and the ask can sit on opposite sides of your threshold at the same moment.</p>\n<h2>Predict the result on paper</h2>\n<p>Draw two columns labelled Bid and Ask. On the first line write 1.08492 and 1.08504. On the second line write 1.08501 and 1.08513. These are invented snapshots of the same symbol. Circle every value above 1.08500. Now cover the Ask column with your hand. Which line still has a circle? Only the second line meets your bid condition. An alert watching the ask would already qualify on the first line.</p>\n<h2>Build one alert on a demo terminal</h2>\n<p>In desktop MT5, open the Alerts tab of the Toolbox and press Insert. Choose a symbol you can see in Market Watch, including its exact suffix. Select the sound action, choose the condition <strong>Bid &gt;</strong> and enter a threshold suited to the prices displayed for that demo symbol. Read the condition aloud before saving it. “Greater than” also matters when the bid lands exactly on the threshold. Equality alone does not satisfy this condition.</p>\n<h2>Record what you can verify</h2>\n<p>Write down the symbol, quote side, threshold and observation time. If you hear the alert, record those details before looking at the next quote. A rapidly updating row may already show a different price by the time you read it. If the terminal stays quiet, revisit your saved condition and compare it with the correct column. You can finish the exercise using the paper example even if the live demo quote never crosses your level.</p>\n<p>Remove the practice alert when you finish so a later sound has a clear meaning. For more exercises, visit <a href=\"/education\">BDFX Education</a>.</p>\n<p><a href=\"https://www.metatrader5.com/en/terminal/help/trading/performing_deals\">MetaQuotes desktop guide to configuring alerts</a></p>"
  },
];
module.exports = posts.map(post => ({ ...post, author: "Billion Dollar FX", coverImage: "https://www.billiondollarfx.com/social-card.png", coverAlt: `Billion Dollar FX learning guide: ${post.title}`, faqs: [], allowComments: false }));
