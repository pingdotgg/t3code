# Moving your records into Avalon Flow

Avalon Flow can take in what you kept in another system. Clients, prospects, their contacts and deals come
in from a spreadsheet, in Avalon Flow itself. Projects, Work entries, entries of your lists (expenses,
invoices, dates or any list you define) and payments received come in through one command on the
machine that hosts Avalon Flow. Only the owner and co-owners import.

Avalon Flow was called Kin before, and the command and file format below keep that name (`t3 kin
import`, `"format":"kin-import"`). Type them as shown.

## Clients, contacts and deals from a spreadsheet

In Clients, choose **Add**, then **Import a file** (on the phone, the import button beside Add; on
the web, also "Import a file" in the command palette). Choose a CSV file: a spreadsheet saved as
CSV, or the export of the CRM you use now. Avalon Flow reads UTF-8 and UTF-16, separated by commas,
semicolons or tabs, up to 50,000 rows and 10 MB. Nothing is added until you import.

1. **Columns.** Avalon Flow proposes where each column goes from its header: Company, Contact name,
   E-mail, Phone, Opportunity, Amount, Stage, Close date, Owner and the like. Change any that are
   wrong, or leave a column out. A contact may have several emails and phones: give each its own
   column, or put several in one cell, separated by `;` (emails also by `,`).
2. **Check.** Avalon Flow shows what it will add, which rows match clients you already have and how it
   knows, and what needs a look. Each row goes under the company its own row names: it matches a
   client you have only by the same name (case, spacing and punctuation aside), and rows naming
   the same company become one client. A row that names no company goes with the client of a
   contact's email, or of the email's web domain.
3. **Decide.** A name only close to one you have, such as "Lumen Grove (Oslo)" beside Lumen
   Grove, or one whose contact's email is already at another client, is never merged by itself:
   it is marked **Decide**, and you pick the client it is, a new one, or leave its rows out. Names
   that differ in their numbers, such as Works 001 and Works 002, are different companies. A deal stage that isn't one of yours is never made up: pick which
   of your stages those deals go in. Avalon Flow also asks the currency of amounts written without one,
   and whether days like 03/04/2026 are written day first or month first.
4. **Import.** A client or contact you already have only gains what it lacks; nothing you typed
   changes. Deals arrive open, with no next step, and nobody is pinged about them. Importing the
   same file again changes nothing.

**Earlier imports** lists each file with who brought it in, when and what it added. **Undo this
import** takes away what that import added, and empties what it filled in on clients and contacts
you had. Anything someone changed since, or that something else now uses, stays and is listed
with the reason. A client or prospect someone logged a call, meeting or email with stays too, with
its contacts. An undo that can't finish takes nothing away. An import already undone says so.

A "Why we may mail them" column isn't imported yet; it is listed under "Not imported".

## The import file (on the host)

An import is one text file with one JSON object per line. The first line names the import and
the lists it needs. Each line after it is a client, a project or an entry, and may refer only to
lines above it:

```jsonl
{"format":"kin-import","version":1,"batch":"oldbooks","source":"Old Books","asOf":"2026-07-31","lists":[{"list":"invoices","template":"invoices"}]}
{"client":{"source":"c1","name":"Acme","createdAt":"2026-04-02"}}
{"entry":{"source":"i1","list":"invoices","title":"April retainer","state":"waiting","client":"c1","date":"2026-04-30","amount":"48250.00","number":"INV/26-27/004","payments":[{"source":"p1","amount":"48250.00","paidOn":"2026-05-20"}]}}
{"entry":{"source":"t1","list":"work","title":"Renew the domain","due":"2026-07-01"}}
```

- Every row has a `source` id: what the old system called it. Avalon Flow uses it to know a row it has
  imported before.
- A list named in the first line is made if you don't have it yet, from a template or with your
  own fields, states and categories. A list you already have only gains new fields and categories.
- A contact is a `contact` row naming its `client`, with `name`, `role`, `notes`, and `emails`
  and `phones` as lists, main one first. Avalon Flow cleans them as it does for a contact you type, and
  keeps at most eight of each.
- A deal is a `deal` row naming its `client`, `title` and `stage` (one of your stage ids), with
  `value` (`{"amount":"18000","currency":"EUR"}`), `expected` (a day) and `owner` if you have
  them. Deals come in through **Import a file** in Avalon Flow; the command reports deal rows as left out.
- Amounts in the JSON Lines file use a decimal point and can group digits with commas, as in
  `1450.50`, `1,450.50`, or `12,34,567`. They use the list's currency unless a row names
  another. Dates are days (`2026-04-30`) or times with an offset.
- An entry whose amount is over a thousand times the largest in its list, or an invoice dated after
  its own due day, is refused as a likely slip. Add `"confirmed":true` to the entry if it is right.
- `"suggested":true` marks an entry an agent suggested that nobody has kept yet. Download
  everything writes it, and the entry comes back as a suggestion, in no money figure until you keep
  it. Without it, an entry comes in kept.
- An invoice keeps the number it was issued. Avalon Flow's own numbering carries on after the highest
  imported number in that year's series.
- Payments are recorded as **Record payment** records them: an invoice paid in full becomes Paid,
  on the day of its last payment.
- A payment whose note holds a receipt number the old system issued, such as
  `Advance received; receipt note QST-RN/2026-27/001`, keeps it: the receipt Avalon Flow makes for that
  payment carries the same number, and Avalon Flow's receipt numbering carries on after the highest one
  in that year's series.
- `asOf` is the last day the old system was kept up. Entries still open from before it get a note
  saying so, so nobody takes an old to-do for current.

## Filling in entries you already have

To add missing details to an entry, use its list and key. Give a `match` row its own source id
and only the fields or notes you want to fill. Leave out the title, amount and other entry
details. Anything already filled stays as it is.

```jsonl
{"entry":{"list":"expenses","source":"funding-12","match":"EXP-12","fields":{"fundedBy":"person-27","reimbursement":"owed"}}}
```

In a person field, use a current teammate's person id or `"owner"` for yourself. The plan shows
which entries matched and which fields it would fill. Applying the file again leaves
those fills as they are.

Add `"void":true` to a `match` row to void that entry after any fills, with the same rules as in
Avalon Flow: Void on a numbered entry such as an invoice, or the list's Void state, as on an expense.

## Plan first, then apply

On the host, run a plan. It changes nothing. It reports what it would make, what was imported
before, every line it can't take and why, and money totals per list to check against the old
system:

```sh
t3 kin import --file ./oldbooks.jsonl
```

When the plan reads right, apply it:

```sh
t3 kin import --file ./oldbooks.jsonl --apply
```

Running it again is safe. Rows imported before are skipped, and anything you or an agent changed in
Avalon Flow since is left alone and listed. If an import stops part way, run it again to finish it. A file
takes up to 200,000 rows; for more, split it into files with the same `batch` and import them in
order. Open Avalon Flow screens show the imported records after a refresh.

## Undoing an import

If the result is wrong, take the batch away. As with importing, see the plan first:

```sh
t3 kin import --undo oldbooks
t3 kin import --undo oldbooks --apply
```

Undo removes the clients, projects, entries and payments the batch made, and lists it made that
hold nothing else. It leaves alone, and lists, entries someone changed since the import (add
`--include-changed` to remove those too), and anything still used by a record that stays, such as
a client you've since added work for or logged contact with. An invoice or receipt you've paid in
Avalon Flow or given an Avalon Flow number always stays, with or without `--include-changed`. Invoice numbering
doesn't go back, so no number is ever issued twice. You can apply the same file again afterwards.
Entry keys such as `C-4` don't go back either, so what an agent remembers about a removed entry
never passes to a new one; only a list the undo removed starts its keys again if it is made again.

A matched entry is not removed. Undo empties only the fields and notes the batch filled, and takes
back a void it made. If the entry changed since, Avalon Flow leaves it as it is and lists it; add
`--include-changed` to empty those same fields, and take back the void, even if someone has edited
it.

## What an import doesn't do

- It brings no files. Put links to where your documents live in a text field instead.
- It sends nothing: no notifications, reminders or messages, and no agent is woken, however old or
  overdue the entries are.
- It doesn't fill your company profile or bank details. Set those in Avalon Flow yourself.
