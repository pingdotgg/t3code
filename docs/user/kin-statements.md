# Bank and card statements

Send your monthly bank or card statement to your Chief of Staff in chat, and Avalon Flow works out which
invoices were paid and which expenses the debits were. Nothing is recorded until you confirm.

## Sending a statement

Attach the statement your bank lets you download: a PDF, CSV, XLS or XLSX. Avalon Flow checks every
row against the statement: the opening balance plus credits less debits must come to the closing
balance and each running balance must follow from the one before. For a PDF, each row's date,
amount and balance must also be printed on its line of the page, and every line that starts with
a date must be a row or something Avalon Flow can see isn't one. When Avalon Flow's own reading of a PDF doesn't
pass, your agent reads its pages instead, and Avalon Flow takes each row's numbers from the PDF's own text
and tells the agent which row doesn't hold until it does. Matches start ticked only when all of
this holds; otherwise the card says what Avalon Flow couldn't confirm, and nothing is ticked for you.

If the PDF is password-protected, a card asks for the password. Type it there and it goes to Avalon Flow
only. If you write it in a message instead, Avalon Flow uses it once to open the file and doesn't store it
in its own records, but your message still contains it, so delete the message if you'd rather it
didn't. Avalon Flow tries at most five passwords from the chat for a file; the card still takes the right
one after that. Tick
**Remember for this account** and the next statement for that account opens on its own. The
same card has **Forget the password** later.

A scanned statement has no text to read. Your agent reads the pages instead, and the review card
says the rows came from images, so check the amounts against the statement before you tick them.

## Reviewing and confirming

One review card shows the statement in three groups:

- **Matched**: credits that pay an open invoice, and debits that pay an expense. A credit for
  the invoice less 10% or 2% shows as paid with TDS deducted, and records the TDS as its own
  line. Untick any you want to leave.
- **Paying a partner back**: a debit whose narration names a partner and that adds up exactly to
  their oldest expenses owed by its day, less refunds on them, shows under Matched as repaying them.
  One payment often covers several. A credit from a partner whose refunds outweigh what they paid
  settles with them the same way. Confirm marks those expenses repaid on the row's day and links
  them to its bank row. If any of them was edited, voided or repaid since Avalon Flow read the statement,
  Confirm records nothing and asks you to read it again. A row that names a partner is never
  offered as a new expense: when it doesn't add up to their oldest expenses, they're owed nothing
  in its currency, or it looks like a repayment you already marked, it stays in Not matched, left
  for later, with why. Part repayments aren't tracked yet. A debit that doesn't name the partner
  is never offered as repaying them, and expenses a partner paid themselves are never matched to
  the company's own debits.
- **Pick a match**: rows that fit more than one entry. Pick one, or leave it for later.
- **Not matched**: each row starts as left for later, with what Avalon Flow suggests beside it. Make a
  debit a new expense, mark a row a transfer between your own accounts, or ignore it. **Use
  Avalon Flow's suggestions** takes them all at once.

**Confirm** records exactly what the card shows, all or nothing. If something changed since Avalon Flow
read the statement, such as an invoice paid in the meantime, nothing is recorded and the card
says why. Money and Invoices update straight away.

After you confirm, your agent goes through the rows still unexplained with you, until none are
left or you say leave them.

Every row is kept in the **Bank transactions** list, so rows you left for later stay there as
unexplained. If you already keep a list called Bank transactions, Avalon Flow uses it and knows the rows
already in it. Sending the same statement again, or one that overlaps the last, adds no row
twice. Bank transactions never count as spending or income in Money.

## How far Avalon Flow sees your bank

Avalon Flow sees your bank only through the statements you confirm. Money shows the day it sees your bank
to, such as **Bank known to Oct 31**, with **Upload a statement** to send the next one. An invoice
still owed says it isn't recorded as paid and where the bank is known to, and each payment says
whether it came from a statement or who recorded it.

A missing month holds that day back, even when later months are in: send the gap to move it on.
Once a month has been over for five days without its statement, the morning brief says so once,
with how many invoices it would confirm. A playbook's `statement_due_days` changes the five days.

## Reading a statement again

**Read again** on a statement's card reads its file afresh, using a remembered password or asking
for it. Rows this statement already recorded are found again by date, amount and direction, however
the new reading spells them, and only rows not yet in Bank transactions are offered. If a row it
recorded before isn't in the new reading, the card names it and ticks nothing, so you decide.
Until you confirm again, **Undo** on the new card takes back what the earlier confirm recorded.
You can also ask your agent to read it again, or run
`t3 kin statement reread --statement <id> --apply` (the command keeps the product's earlier name, Kin) on the computer running Avalon Flow. Without `--apply`
the command only reports where the statement stands and changes nothing.

## Undoing a statement

**Undo this statement** on the card takes back everything it recorded: payments, TDS lines,
expenses marked paid, partners' expenses marked repaid, and expenses it created, across every
confirm since a read again; the card says how many rows came from each. Each entry's history
shows both the change and the undo. An entry someone changed by hand since, such as a repaid
day, keeps its whole row. You can confirm the card again afterwards.
