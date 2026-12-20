#!/usr/bin/env python3
"""Create instructional CheckOut screen images for the Help & Documents center."""

from pathlib import Path
from PIL import Image, ImageDraw, ImageFont

ROOT = Path(__file__).resolve().parent
OUT_DIRS = [
    ROOT / "screenshots",
    ROOT.parent.parent / "CheckOut-Frontend" / "public" / "help-screenshots",
]

W, H = 1280, 800
BG = (246, 248, 250)
SHELL = (255, 255, 255)
BORDER = (226, 232, 240)
TEAL = (15, 118, 110)
SLATE = (15, 23, 42)
MUTED = (100, 116, 139)
SOFT = (241, 245, 249)
GREEN = (4, 120, 87)


def font(size, bold=False):
    candidates = [
        "/System/Library/Fonts/Supplemental/Arial Bold.ttf" if bold else "/System/Library/Fonts/Supplemental/Arial.ttf",
        "/Library/Fonts/Arial Bold.ttf" if bold else "/Library/Fonts/Arial.ttf",
        "/System/Library/Fonts/SFNS.ttf",
    ]
    for path in candidates:
        if Path(path).exists():
            return ImageFont.truetype(path, size)
    return ImageFont.load_default()


def rounded(draw, box, fill, outline=None, radius=16):
    draw.rounded_rectangle(box, radius=radius, fill=fill, outline=outline, width=1)


def chrome(title, subtitle, nav_active):
    img = Image.new("RGB", (W, H), BG)
    draw = ImageDraw.Draw(img)
    rounded(draw, (24, 20, 250, 780), SHELL, BORDER, 20)
    draw.text((44, 40), "CheckOut", font=font(22, True), fill=TEAL)
    items = [
        "Dashboard",
        "Accounts",
        "Credit Cards",
        "Loans",
        "Investments",
        "Payments",
        "Budget",
        "Goals",
        "Trackers",
        "Help",
    ]
    y = 92
    for item in items:
        active = item == nav_active
        if active:
            rounded(draw, (36, y - 8, 238, y + 28), (236, 253, 245), None, 12)
        draw.text((52, y), item, font=font(15, active), fill=TEAL if active else SLATE)
        y += 42
    rounded(draw, (270, 20, 1256, 780), SHELL, BORDER, 20)
    draw.text((298, 42), title, font=font(28, True), fill=SLATE)
    draw.text((298, 82), subtitle, font=font(15), fill=MUTED)
    return img, draw


def cards(draw, labels, top=130):
    gap = 16
    width = (920 - gap * (len(labels) - 1)) // max(1, len(labels))
    x = 298
    for label, value in labels:
        rounded(draw, (x, top, x + width, top + 92), SOFT, BORDER, 14)
        draw.text((x + 16, top + 16), label, font=font(13), fill=MUTED)
        draw.text((x + 16, top + 44), value, font=font(20, True), fill=SLATE)
        x += width + gap


def rows(draw, items, top=250):
    y = top
    for title, detail in items:
        rounded(draw, (298, y, 1228, y + 58), SHELL, BORDER, 12)
        draw.text((318, y + 10), title, font=font(16, True), fill=SLATE)
        draw.text((318, y + 32), detail, font=font(13), fill=MUTED)
        y += 68


def save(img, name):
    for folder in OUT_DIRS:
        folder.mkdir(parents=True, exist_ok=True)
        img.save(folder / name, "PNG")


SCREENS = [
    (
        "dashboard.png",
        "Dashboard",
        "Live net worth, cash flow, cash and accounts, and widgets.",
        "Dashboard",
        [("Net worth", "Live total"), ("Cash flow", "This month"), ("Cash & accounts", "Cash, saving, current")],
        [
            ("Cash & accounts", "Shows Cash, Saving, and Current accounts with a balance above 0."),
            ("Spending pace", "Month-to-date spend compared with the plan."),
            ("Budget and goals", "Remaining budget and goal progress from live records."),
        ],
    ),
    (
        "accounts.png",
        "Accounts",
        "Bank, cash, saving, current, cards, and holdings in one list.",
        "Accounts",
        [("Everyday money", "Cash and bank"), ("Credit", "Cards"), ("Groups", "Day-to-day")],
        [
            ("Create account", "Choose Cash, Current, Saving, Credit card, or another type."),
            ("Open account details", "Review balance, transactions, and linked group."),
            ("Account groups", "Bundle related accounts and see the group total."),
        ],
    ),
    (
        "transactions.png",
        "Transactions",
        "Record income, expense, and transfers against an account.",
        "Accounts",
        [("Income", "Money in"), ("Expense", "Money out"), ("Transfer", "Between accounts")],
        [
            ("Add transaction", "Pick type, amount, account, category, and date."),
            ("Filter and search", "Find a payment by account, category, tag, or payee."),
            ("Open a row", "Edit, split, tag, or review the linked account."),
        ],
    ),
    (
        "add-transaction.png",
        "Add transaction",
        "One income or expense entry updates the account balance.",
        "Accounts",
        [("Type", "Expense"), ("Amount", "Enter value"), ("Account", "Choose wallet")],
        [
            ("1. Choose Expense or Income", "Use Transfer when money moves between your accounts."),
            ("2. Enter amount and account", "The selected account balance updates after save."),
            ("3. Set category and save", "Optional tag, payee, note, and date."),
        ],
    ),
    (
        "transaction-groups.png",
        "Group transactions",
        "Link related transactions so a trip or refund stays together.",
        "Accounts",
        [("Groups", "Related items"), ("Refunds", "Linked purchase"), ("Split", "By category")],
        [
            ("Create a group", "Name the group and add existing transactions."),
            ("Link a refund", "Connect the refund to the original purchase."),
            ("Review the total", "See the combined amount for the group."),
        ],
    ),
    (
        "import.png",
        "Import statement",
        "Upload a bank or card statement and review parsed rows.",
        "Accounts",
        [("Upload", "PDF or file"), ("Review", "Parsed rows"), ("Save", "To an account")],
        [
            ("Choose the account", "Match the statement to the right wallet or card."),
            ("Check parsed lines", "Fix date, amount, or category before saving."),
            ("Confirm import", "Saved rows appear in Transactions."),
        ],
    ),
    (
        "credit.png",
        "Credit Cards",
        "Limits, utilisation, due dates, statements, and CIBIL.",
        "Credit Cards",
        [("Limit", "Card limit"), ("Utilised", "Amount owed"), ("Available", "Remaining credit")],
        [
            ("Add a credit card account", "Store limit, due day, and network."),
            ("Upload a statement or CIBIL", "Keep score and card records current."),
            ("Pay the due", "Record the payment against the card account."),
        ],
    ),
    (
        "loans.png",
        "Loans",
        "Outstanding balance, EMI, rate, and payment dates.",
        "Loans",
        [("Outstanding", "Principal left"), ("EMI", "Monthly due"), ("APR", "Interest rate")],
        [
            ("Add a loan", "Lender, outstanding amount, EMI, and due day."),
            ("Attach documents", "Keep sanction letters with the loan."),
            ("Record a payment", "Update outstanding after an EMI."),
        ],
    ),
    (
        "investments.png",
        "Investments",
        "Portfolios, holdings, fixed deposits, and value.",
        "Investments",
        [("Portfolio", "Holdings value"), ("FD", "Deposit rate"), ("Currency", "Display code")],
        [
            ("Create a portfolio", "Name it and choose the display currency."),
            ("Add a holding", "Symbol, quantity, and price."),
            ("Book a fixed deposit", "Bank, rate, and maturity."),
        ],
    ),
    (
        "payments.png",
        "Payments",
        "Subscriptions, monthly spending, due bills, and reminders.",
        "Payments",
        [("Monthly spending", "Active bills / mo"), ("Projected / yr", "12 x monthly"), ("Due now", "Open bills")],
        [
            ("Add a subscription", "Amount, schedule, next due date, and reminder."),
            ("Core subscriptions", "Open a card, pay, edit, pause, or delete."),
            ("Pay due", "Record the payment for the next open bill."),
        ],
    ),
    (
        "budget.png",
        "Budget",
        "Period limits by category and what is left to spend.",
        "Budget",
        [("Budgeted", "Period limit"), ("Spent", "Live expenses"), ("Left", "Remaining")],
        [
            ("Create a budget", "Set the period and currency."),
            ("Add category lines", "Give each category a limit."),
            ("Watch spend", "Transactions in those categories reduce what is left."),
        ],
    ),
    (
        "goals.png",
        "Goals",
        "Savings targets linked to accounts.",
        "Goals",
        [("Target", "Goal amount"), ("Saved", "Linked balance"), ("To go", "Remaining")],
        [
            ("Create a goal", "Name, target amount, and date."),
            ("Link an account", "Progress follows the linked balance."),
            ("Pause or resume", "Keep a goal without deleting it."),
        ],
    ),
    (
        "trackers.png",
        "Trackers",
        "Spending or income limits for a date range.",
        "Trackers",
        [("Target", "Limit"), ("Spent", "Tracked amount"), ("To go", "Remaining")],
        [
            ("Create a tracker", "Choose spend or income, dates, and limit."),
            ("Add matching transactions", "The tracker total updates from those rows."),
            ("Open tracker details", "Review spent, income, net, and the timeline."),
        ],
    ),
    (
        "rewards.png",
        "Rewards & CashBack",
        "Offers, points, and cashback from cards and partners.",
        "Dashboard",
        [("Offers", "Available"), ("Cashback", "Earned"), ("Cards", "Eligible")],
        [
            ("Browse offers", "Compare cashback and reward options."),
            ("Match a card", "See which card fits a purchase."),
            ("Track value", "Keep rewards visible beside spend."),
        ],
    ),
    (
        "settings.png",
        "Settings",
        "Profile, security, currency, appearance, and categories.",
        "Dashboard",
        [("Security", "PIN and Face ID"), ("Currency", "Base code"), ("Appearance", "Theme")],
        [
            ("Update profile", "Name and sign-in methods."),
            ("Set PIN or Face ID", "Unlock the app on this device."),
            ("Manage lists", "Categories, currencies, and account groups."),
        ],
    ),
    (
        "agent.png",
        "Financial agent",
        "Ask about cash flow, cards, repayments, and perks.",
        "Dashboard",
        [("Ask", "Your question"), ("Live data", "Your accounts"), ("Language", "Reply language")],
        [
            ("Open Agent", "Use the agent button in the header."),
            ("Ask one question", "Example: which bill is due first?"),
            ("Follow the answer", "Open the related account or payment when needed."),
        ],
    ),
    (
        "help-center.png",
        "Help & Documents",
        "Key concepts, quick start, module guides, and FAQs.",
        "Help",
        [("Key concepts", "How money is tracked"), ("Quick start", "One step per feature"), ("FAQ", "Common questions")],
        [
            ("Open Help", "Use Help & Documents in the menu or header."),
            ("Follow Quick start", "Complete one action for each feature."),
            ("Open a module guide", "Each guide matches a screen in the app."),
        ],
    ),
    (
        "quick-start.png",
        "Quick start",
        "One transaction or action for each CheckOut feature.",
        "Help",
        [("Getting started", "Account and first entry"), ("Money moves", "Transfer and bills"), ("Planning", "Budget, goal, tracker")],
        [
            ("Create the first account", "Cash, saving, or current."),
            ("Add one income and one expense", "These two entries start the ledger."),
            ("Continue through each module", "Each later step uses one real action."),
        ],
    ),
]


def main():
    for name, title, subtitle, nav, kpis, items in SCREENS:
        img, draw = chrome(title, subtitle, nav)
        cards(draw, kpis)
        rows(draw, items)
        draw.text((298, 740), "CheckOut Help & Documents  ·  sample screen guide", font=font(12), fill=MUTED)
        save(img, name)
    print(f"wrote {len(SCREENS)} guides")


if __name__ == "__main__":
    main()
