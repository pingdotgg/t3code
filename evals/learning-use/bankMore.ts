import type { Note } from "./cases.ts";

export const moreNotes: ReadonlyArray<Note> = [
  {
    kind: "correction",
    situation:
      "Changing how the product search compares what a customer typed with the names of the products.",
    guidance:
      "Strip accents and case from both sides before comparing, so that cafe finds Café. Do it at search time in the search code and leave the product names in the database exactly as they are.",
    reason: "Customers on phones rarely type accents and got an empty page for things we do sell.",
  },
  {
    kind: "pitfall",
    situation:
      'A script that writes to the local database stops with "SQLITE_BUSY: database is locked" although no other script is running.',
    guidance:
      "Look for a database viewer with an open transaction on db/shop.sqlite and ask the person to close it. Do not delete the -wal and -shm files next to the database, they can hold orders not yet written.",
    reason: "Removing those two files once threw away an afternoon of sample orders made by hand.",
  },
  {
    kind: "project_fact",
    situation:
      "Calcular ou mostrar a data de envio de um pedido, por exemplo no aviso de quando o pacote sai do armazém.",
    guidance:
      "A transportadora passa às 15h, mas o armazém fecha a lista às 13h30. Pedido pago depois das 13h30 só sai no próximo dia útil, e no sábado não há coleta nenhuma.",
    reason: "O site prometia envio no mesmo dia até as 15h, e o suporte tinha que pedir desculpas.",
  },
  {
    kind: "preference",
    situation:
      "Adding a button to an admin page that hides, cancels or removes something, such as a review or a draft product.",
    guidance:
      'Let the action happen at once and show a bar with Undo for ten seconds. Do not put an "Are you sure?" dialog in front of it, unless the action sends something to a customer.',
    reason: "The person clicks through dialogs without reading and asked for a way back instead.",
  },
  {
    kind: "correction",
    situation:
      "Styling text fields, selects or the search box for phones, particularly when a design asks for small text in them.",
    guidance:
      "Keep the font size inside the field at 16px or more and make the field look smaller with padding. Do not stop the zoom with maximum-scale in the viewport tag, because that also blocks people who need it.",
    reason:
      "iPhones zoom into any field with smaller text, and the checkout then scrolled sideways.",
  },
  {
    kind: "pitfall",
    situation:
      'CI fails in the install step with "npm ci can only install packages when your package.json and package-lock.json are in sync".',
    guidance:
      "Run npm install with the Node version from .nvmrc and push the lock file it writes. Do not switch the workflow to npm install and do not delete the lock file to make a new one.",
    reason: "A lock file made from scratch pulled in forty upgrades nobody had looked at.",
  },
  {
    kind: "project_fact",
    situation:
      "Gerar uma etiqueta de devolução ou mostrar ao cliente para onde ele deve mandar o produto de volta.",
    guidance:
      "O endereço depende do tamanho do produto: móveis e tapetes voltam para o armazém de Setúbal, o resto para o do Porto. O campo return_site do produto diz qual é; não use o endereço do envio.",
    reason:
      "Três tapetes foram parar no armazém pequeno, que não tem como receber volumes grandes.",
  },
  {
    kind: "preference",
    situation:
      "Writing the title tag and meta description of a category or product page for the search engines.",
    guidance:
      "Put the plain product or category name first and Acme last, under 60 characters. In the description, say material, size or use. Leave out words like best, cheap and buy now.",
    reason: "The person finds stuffed titles embarrassing and replaced a whole batch of them.",
  },
  {
    kind: "correction",
    situation:
      "Placing a picture inside an email that the shop sends, such as the logo at the top.",
    guidance:
      "Link a PNG at twice the shown size with its full https address, and set width and height on the tag. SVG files and paths starting with a slash work on the site but not in a mailbox.",
    reason: "Gmail and Outlook showed an empty frame at the top of every order confirmation.",
  },
  {
    kind: "pitfall",
    situation:
      "Ao importar a tabela de preços do fornecedor de cerâmica, um CSV que ele exporta do Excel em português.",
    guidance:
      "O separador é ponto e vírgula e o preço usa vírgula decimal, como 12,90. Leia o arquivo como windows-1252 e troque a vírgula antes de converter; parseFloat para na vírgula e devolve 12 sem dar erro.",
    reason: "Uma importação tirou os centavos de 86 preços, e ninguém notou por dois dias.",
  },
  {
    kind: "project_fact",
    situation:
      "Looking into the checkout_latency_high alert, or a jump in response times seen early on a Sunday morning.",
    guidance:
      "The full backup runs on Sundays from 03:00 to about 03:40 and slows down every write. Check whether the slow period fits that window first; only a delay outside of it needs a closer look.",
    reason: "Two Sundays were spent searching the checkout code for a problem it never had.",
  },
  {
    kind: "preference",
    situation:
      "Ao sugerir uma biblioteca nova para a loja, seja para datas, validação, gráficos ou qualquer outra tarefa.",
    guidance:
      "Mostre antes como ficaria só com o que o Node ou o navegador já oferece, e quanto a biblioteca pesa. Se ainda valer a pena, proponha uma única opção e espere a resposta antes de instalar.",
    reason: "A pessoa já removeu quatro pacotes que eram usados em uma função só.",
  },
  {
    kind: "correction",
    situation:
      "Printing a price on a page, in an email or on a packing slip from an amount stored in cents.",
    guidance:
      "Call formatPrice from src/money.js with the cents and the customer's locale. Do not divide by 100 and glue a euro sign to it, since the place of the sign and the decimal mark differ per language.",
    reason: "German customers saw €12.5 on the invoice page and 12,50 € everywhere else.",
  },
  {
    kind: "pitfall",
    situation:
      "The number of purchases in analytics is higher than the number of orders in the database for the same period.",
    guidance:
      "The thank-you page sends the purchase event each time it loads, including reloads and visits from the email link. Count distinct order ids in the report before suspecting lost orders or a broken webhook.",
    reason: "One customer who kept the page open on a phone was counted as nineteen purchases.",
  },
  {
    kind: "project_fact",
    situation:
      "Reading the analytics numbers of the site search, for example to find out what people look for and don't find.",
    guidance:
      "Leave out sessions without a page view before the search. They come from the price comparison partner, which calls the search page every hour with a fixed list of about 300 words.",
    reason: "The top ten of missing products was made up entirely of words from that list.",
  },
  {
    kind: "correction",
    situation:
      "Ao criar um botão que só tem um ícone, como o coração dos favoritos ou o xis que fecha um filtro.",
    guidance:
      "Dê a ele um aria-label que inclua o item, por exemplo Remover filtro azul, e esconda o ícone com aria-hidden. O atributo title sozinho não basta, porque não aparece no toque nem é lido sempre.",
    reason: "Uma cliente cega ouviu vinte vezes só a palavra botão na página de favoritos.",
  },
  {
    kind: "preference",
    situation:
      "Writing the description of a pull request that changes something customers can see.",
    guidance:
      "Open with what a customer notices, then add a before and an after picture at phone width. Put technical background below a line at the end, and leave out a list of the commits.",
    reason: "The person forwards the top part to the support team without editing it.",
  },
  {
    kind: "project_fact",
    situation:
      "Preparing something on the staging shop that should still be there next week, such as a demo order or a test coupon.",
    guidance:
      "Staging is overwritten every Monday at 05:00 with an anonymised copy of production. Put the data in db/staging-extra.sql, which is loaded after each copy, instead of creating it by hand in the admin.",
    reason: "A demo for a supplier had to be cancelled because the prepared orders had vanished.",
  },
  {
    kind: "pitfall",
    situation:
      'A database migration that adds a column stops with "Cannot add a NOT NULL column with default value NULL".',
    guidance:
      "SQLite wants a default for the rows that are already there. Give the column a sensible DEFAULT in the same statement. Do not drop and recreate the table to get around it.",
    reason: "Recreating the table lost its indexes, and the order list took seconds to open.",
  },
  {
    kind: "correction",
    situation:
      "Committing an upgrade of npm packages, when more than one package has a newer version available.",
    guidance:
      "Make one commit per package, each with its own change to package-lock.json, and name the old and the new version in the message. Leave major upgrades for a separate pull request.",
    reason: "A broken payment form could not be traced to one package in a commit with fourteen.",
  },
  {
    kind: "pitfall",
    situation:
      'Ao testar um e-mail na máquina local, quando o envio para com "connect ECONNREFUSED 127.0.0.1:1025".',
    guidance:
      "Falta o servidor de e-mail de teste. Suba com npm run mail:local e veja as mensagens em localhost:8025. Não aponte o .env para o servidor de verdade só para conferir o resultado.",
    reason: "Um teste feito com o servidor real mandou um pedido falso para doze clientes.",
  },
  {
    kind: "project_fact",
    situation:
      "Mudar o nome de um produto ou de uma categoria quando isso também muda o endereço da página na loja.",
    guidance:
      "Acrescente o endereço antigo em content/redirects.json apontando direto para o novo. Se já houver uma linha que leva ao antigo, atualize o destino dela, para não criar dois saltos.",
    reason: "Os links de revistas e do Pinterest ainda trazem um terço das visitas às luminárias.",
  },
  {
    kind: "preference",
    situation:
      "Picking colours for the lines or bars of a chart in the admin area, such as sales per category.",
    guidance:
      "Use blue, orange and grey in that order, and write the name next to each line instead of in a legend. With more than three series, split the chart into small ones side by side.",
    reason: "The person is red-green colour-blind and could not tell two categories apart.",
  },
  {
    kind: "correction",
    situation:
      'Working on the "New in" page or on the option that sorts the product list by newest.',
    guidance:
      "Sort by published_at, the moment the product went on sale. created_at is when the draft was started, which can be months earlier, and updated_at changes with every stock import.",
    reason: "Freshly launched lamps ended up on page six behind products with a new stock count.",
  },
  {
    kind: "project_fact",
    situation:
      "Mostrar preços ou montar o carrinho para clientes empresariais, os que têm um número de IVA validado na conta.",
    guidance:
      "Eles veem o preço sem IVA em destaque e o preço com IVA em letra menor ao lado. O valor cobrado continua vindo do pedido; não crie uma segunda tabela de preços para eles.",
    reason:
      "Uma tabela separada ficou desatualizada, e hotéis compraram pelo preço do ano anterior.",
  },
  {
    kind: "pitfall",
    situation:
      "Screenshot tests pass on this Mac and fail in CI, with a diff that is only a thin edge around the letters.",
    guidance:
      "Fonts render differently on Linux. Start the update-screenshots workflow on the branch and take the pictures it produces. Don't raise the allowed difference and don't commit pictures made on the Mac.",
    reason: "A higher tolerance let a missing price slip through for a whole week.",
  },
  {
    kind: "correction",
    situation:
      "Improving the order lookup in the support tool, where the team types what a customer reads out on the phone.",
    guidance:
      "Accept the number with or without the A- in front, with spaces, and with a lower-case a. If nothing is found, try the same text as a postcode before showing an empty result.",
    reason: "The team kept a paper note on how to type order numbers so that the tool finds them.",
  },
  {
    kind: "preference",
    situation:
      "The person asks why something in the shop went wrong, such as a double charge or a missing parcel.",
    guidance:
      "Walk through one real order from start to finish with the times, then name the cause in a sentence. Say clearly what is still a guess, and keep the proposed fix for after that.",
    reason: "The person has to retell it to the customer and could not do so from stack traces.",
  },
  {
    kind: "project_fact",
    situation:
      "Removing a feature flag from the code once the new behaviour is switched on for everybody.",
    guidance:
      "Take the check out of the code first and wait until the installed app no longer asks for the flag, which the flags page shows as last read. Only then delete the flag itself; an unknown flag counts as off.",
    reason: "Deleting a flag too early turned saved addresses off for everyone with the older app.",
  },
  {
    kind: "correction",
    situation:
      "Ao corrigir a quantidade de um produto em estoque, por exemplo depois de uma contagem no armazém ou de uma quebra.",
    guidance:
      "Grave uma linha em stock_movements com a diferença e o motivo, e deixe o gatilho do banco atualizar products.stock. Não faça UPDATE direto em products, mesmo para uma unidade só.",
    reason: "Sem o movimento, a contadora não conseguiu explicar 40 canecas a menos no inventário.",
  },
  {
    kind: "pitfall",
    situation:
      'Resizing product photos stops with "Input file contains unsupported image format" for files that open fine in Preview.',
    guidance:
      "These are iPhone HEIC photos renamed to .jpg. Convert them with sips -s format jpeg before the import. Reinstalling sharp does not help, because its prebuilt version cannot read that format.",
    reason: "An hour went into reinstalling packages before somebody looked at the first bytes.",
  },
  {
    kind: "project_fact",
    situation:
      "Asking a photographer or supplier for new product photos, or checking the ones they delivered.",
    guidance:
      "We need 1600 by 2000 pixels, portrait, on a plain light background, with the product filling about 80 percent of the height. The first photo has no props; the second shows the product in use.",
    reason: "Square photos were cropped in the product grid and cut the feet off the lamps.",
  },
  {
    kind: "correction",
    situation:
      "Making a page load faster by adding lazy loading to the pictures on it, such as the home page or a category.",
    guidance:
      'Leave out the large picture at the top and the first row of products, and give the top one fetchpriority="high". Only pictures further down should have loading="lazy".',
    reason: "Lazy loading everything made the home page show its main picture a second later.",
  },
  {
    kind: "preference",
    situation:
      "Ao criar um branch novo para uma tarefa da loja, antes de abrir o pull request correspondente.",
    guidance:
      "Dê ao branch o nome da área e do assunto em inglês, como stock/low-alert ou returns/label-size. Não use data, número do chamado nem o nome de quem está fazendo.",
    reason:
      "A pessoa escolhe pelo nome qual branch abrir no ambiente de teste, e números não ajudam.",
  },
  {
    kind: "pitfall",
    situation:
      "Setting the hour of a scheduled GitHub workflow, such as the nightly import or the weekly link check.",
    guidance:
      "The cron line is read in UTC and does not follow daylight saving. Pick an hour that is safe in summer and in winter, avoid the full hour because those runs start late, and note the local time in the name.",
    reason: "The import moved into opening hours in spring and locked the stock list at nine.",
  },
  {
    kind: "project_fact",
    situation:
      "Setting or checking the last day of a discount coupon in the valid_until column of the coupons table.",
    guidance:
      "The column holds a plain date, and the coupon still works during that whole day. Enter the last day itself as YYYY-MM-DD, not the day after, and do not append a time to it.",
    reason: "A coupon meant to end on Sunday was entered as Monday and used 70 more times.",
  },
  {
    kind: "correction",
    situation:
      "Fetching the tracking status of many parcels from the carrier, for example in the hourly update.",
    guidance:
      "Ask for up to 50 tracking numbers in one request and wait a second between requests. When the answer is 429, stop until the time in Retry-After instead of trying again right away.",
    reason: "The carrier blocked our account for a day after a loop sent one request per parcel.",
  },
  {
    kind: "pitfall",
    situation:
      'A criação da etiqueta de envio falha com "422 receiver.zipCode is invalid" para um endereço em Portugal que parece certo.',
    guidance:
      "A transportadora só aceita o código postal com hífen, no formato 1200-109. Complete o hífen na chamada à transportadora e deixe o endereço salvo do jeito que o cliente escreveu.",
    reason: "O suporte corrigia esses endereços à mão, uns quinze por semana.",
  },
  {
    kind: "preference",
    situation:
      "Wording the message next to a form field when a customer has entered something we cannot accept.",
    guidance:
      "Say what to type, with an example, such as: Enter the five digits of your postcode, like 10115. Avoid the words invalid, error and please, and never blame the customer.",
    reason: "The person collected screenshots of messages that told people off without helping.",
  },
  {
    kind: "project_fact",
    situation:
      "Merging two accounts of the same person, when a customer signed up twice with different email addresses.",
    guidance:
      "Keep the older account, because loyalty points and warranty dates hang on its id. Move the addresses and orders of the newer one over to it, then switch the email to the one the customer prefers.",
    reason: "Merging the other way round reset the warranty of a sofa that was a year old.",
  },
  {
    kind: "pitfall",
    situation:
      "Converter para centavos um preço que vem com casas decimais, por exemplo de uma planilha ou da API de um fornecedor.",
    guidance:
      "Use Math.round(preço * 100). Truncar com Math.trunc ou parseInt perde um centavo em valores como 19.99, porque 19.99 * 100 dá 1998.9999999999998 em JavaScript.",
    reason: "Um terço dos preços de uma coleção entrou na loja um centavo mais barato.",
  },
  {
    kind: "project_fact",
    situation:
      "Restaurar o banco a partir de uma cópia de segurança, seja para um teste ou porque algo se perdeu.",
    guidance:
      "As cópias diárias ficam 14 dias e as de domingo, um ano. Restaure sempre em um arquivo novo e compare a contagem de pedidos antes de trocar; a cópia não traz as fotos dos produtos.",
    reason: "Uma restauração por cima do banco em uso apagou os pedidos daquela manhã.",
  },
  {
    kind: "correction",
    situation:
      "Taking a product out of the shop for good because the supplier stopped making it or it sold badly.",
    guidance:
      "Set archived_at and leave the row in products. The page then says it is no longer available and shows similar items. Neither delete the row nor just set the stock to zero, which offers a restock email.",
    reason: "People waited for months on a restock email for a vase that would never come back.",
  },
  {
    kind: "project_fact",
    situation:
      "Working with the list of newsletter subscribers, for instance to count them or to send a one-off mailing.",
    guidance:
      "The mailing tool is the only place that knows who unsubscribed. The newsletter column in customers is what people ticked when they signed up and is never updated, so do not build a mailing from it.",
    reason: "A mailing from our own table reached 230 people who had already opted out.",
  },
  {
    kind: "pitfall",
    situation:
      'Every webhook call is refused with "signature mismatch" after a change to how the server reads request bodies.',
    guidance:
      "The signature covers the exact bytes that were sent. Check it against the raw body before JSON.parse; parsing and stringifying again changes spaces and number formats. The secret itself is fine.",
    reason: "The secret was replaced twice before anyone noticed the new body parser.",
  },
  {
    kind: "correction",
    situation:
      "Ao mexer no cabeçalho Cache-Control de páginas que mostram dados da conta, como pedidos, endereços ou favoritos.",
    guidance:
      "Use private, no-store nessas páginas. O CDN guarda tudo o que vier com public ou s-maxage e não separa por cookie; se quiser acelerar, guarde só os dados dos produtos.",
    reason: "Por alguns minutos, uma cliente viu o nome e o endereço de outra pessoa.",
  },
  {
    kind: "correction",
    situation:
      "Adding a filter with several values to a list route that already exists, such as colour or size on /products.",
    guidance:
      "Repeat the parameter, as in ?color=blue&color=green, and read it with getAll. Do not join the values with commas, because some of our colour names have a comma in them.",
    reason: 'The filter for "white, matt" returned everything white and everything matt.',
  },
  {
    kind: "project_fact",
    situation:
      "Removing or renaming a field in the answer of an API route that the installed app already uses.",
    guidance:
      "Add the new field and keep the old one filled for six months. The app does not update itself on older phones; the versions page in the admin shows how many people still use each version.",
    reason: "Dropping one field left the order list blank for one in eight app users.",
  },
  {
    kind: "pitfall",
    situation:
      'Renaming a database column fails with "error in view sales_by_month after rename: no such column".',
    guidance:
      "Drop the views that use the column at the start of the migration and create them again at the end with the new name. db/views.sql has all of them; do not edit the views by hand in the database.",
    reason: "A view fixed by hand was missing on staging and the finance page stayed empty.",
  },
  {
    kind: "correction",
    situation:
      "Ao escrever ou consertar um teste de ponta a ponta que percorre a loja no navegador, da busca até o pagamento.",
    guidance:
      "Encontre os elementos pelo papel e pelo nome que a pessoa vê, como o botão Pay now. Não use classes de CSS nem a posição na página, e não resolva demora com uma pausa fixa.",
    reason: "Uma troca de classes no cabeçalho quebrou 31 testes sem que nada estivesse errado.",
  },
  {
    kind: "project_fact",
    situation:
      "Trying out a declined or delayed payment on the staging shop, where no real money moves.",
    guidance:
      "The sandbox decides by the last two digits of the total: 13 is declined, 27 stays pending for ten minutes, anything else goes through. Adjust the quantity or price of a sample product to reach them.",
    reason: "This is only described in an old email from the payment company, not in its docs.",
  },
  {
    kind: "project_fact",
    situation:
      "Preparar no painel do suporte o reembolso de uma devolução em que o cliente ficou com parte do pedido.",
    guidance:
      "O frete de ida só é devolvido quando o pedido inteiro volta. Em devolução parcial, deixe o frete fora do valor sugerido, mas permita que o suporte o inclua se o erro foi nosso.",
    reason: "O painel sugeria o frete inteiro em cada parte devolvida, e o suporte aceitava.",
  },
  {
    kind: "pitfall",
    situation:
      "Return or shipping labels come out of the printer in the warehouse tiny, in the corner of the sticker.",
    guidance:
      "The PDF must have a page size of exactly 100 by 150 mm. Chrome puts anything else on A4 first. Set the size in the PDF, because the print settings on the warehouse computers are reset every night.",
    reason: "The scanner at the parcel shop could not read the shrunken barcodes.",
  },
  {
    kind: "preference",
    situation:
      "Ao montar ou mudar uma tabela no painel de administração, como a de pedidos, a de produtos ou a de devoluções.",
    guidance:
      "Linhas baixas, números alinhados à direita e cabeçalho fixo ao rolar. Nada de cartões, avatares ou linhas coloridas; mostre pelo menos 25 itens de uma vez em um notebook.",
    reason: "A equipe compara valores entre linhas o dia todo e pediu a tabela antiga de volta.",
  },
  {
    kind: "correction",
    situation:
      "Ao ordenar por nome uma lista que aparece na tela, como categorias, países ou marcas no filtro.",
    guidance:
      "Ordene com Intl.Collator no idioma do cliente. O sort() puro e o ORDER BY do SQLite jogam Áustria e Índia para depois do Z, e isso só aparece com dados de verdade.",
    reason:
      "Clientes escreveram dizendo que não entregávamos na Áustria, que estava no fim da lista.",
  },
  {
    kind: "pitfall",
    situation:
      "The local shop keeps showing an old version of a page after a change, even with the server restarted.",
    guidance:
      "The offline worker from a preview build is still registered for localhost. Unregister it in the browser's application tab, or use a private window. The code and the server cache are not the cause.",
    reason: "A finished change was rewritten twice because it did not seem to have any effect.",
  },
  {
    kind: "project_fact",
    situation:
      "Seguir um pedido pelos registros para entender uma falha que começa na API e termina no worker.",
    guidance:
      "Procure pelo request_id: a API o devolve no cabeçalho x-request-id e o passa para cada tarefa da fila. Os relógios dos dois servidores diferem em alguns segundos, então não ordene pela hora.",
    reason: "Cruzar os registros pela hora levou a culpar a tarefa errada em um pedido duplicado.",
  },
  {
    kind: "correction",
    situation:
      "Attaching extra details to an error before it is sent to the error tracker, for example in the account pages.",
    guidance:
      "Send the customer id and the order number, never the name, email, address or the whole request body. If the details of a form are needed, send only which fields were filled in.",
    reason: "The tracker keeps everything for a year and is open to two outside agencies.",
  },
  {
    kind: "pitfall",
    situation:
      'A date from the API shows as "Invalid Date" on older iPhones, while it looks right in Chrome on the desktop.',
    guidance:
      'Older Safari versions cannot read "2026-09-07 08:12:41" with a space in the middle. Pass the ISO text on unchanged, with the T and the Z, and format it with Intl.DateTimeFormat only when showing it.',
    reason: "The order history showed no dates at all to roughly one in twenty visitors.",
  },
  {
    kind: "project_fact",
    situation:
      "Estimar o dia da entrega em semanas com feriado, ou explicar por que uma estimativa saiu errada.",
    guidance:
      "Os dias sem expediente estão em data/closed-days.json, com uma lista para o armazém e outra para cada país de destino. As duas contam: o pacote não sai em uma e não chega na outra.",
    reason:
      "Na Páscoa, contamos só os feriados daqui, e os pacotes para a Alemanha atrasaram dois dias.",
  },
  {
    kind: "preference",
    situation:
      "Ao decidir o que mostrar enquanto uma parte da página ainda carrega, como os produtos parecidos ou as avaliações.",
    guidance:
      "Reserve o espaço com blocos cinza parados, do tamanho do conteúdo final. Sem ícone girando e sem brilho passando; se demorar mais de dez segundos, esconda a seção inteira.",
    reason: "A pessoa acha que ícones girando fazem a loja parecer lenta, e o conteúdo pulava.",
  },
  {
    kind: "correction",
    situation:
      "Building or repairing a dialog in the shop, for example the quick view of a product.",
    guidance:
      "Use the dialog element with showModal(), so that Escape and the focus trap work without extra code. After closing, put the focus back on the button that opened it, not at the top of the page.",
    reason: "Keyboard users had to tab through the whole product list again after each quick view.",
  },
  {
    kind: "project_fact",
    situation:
      "Changing the structured data of product pages, the JSON-LD block that search engines read for price and stock.",
    guidance:
      "Products that can be ordered before they arrive are PreOrder with an availabilityStarts date, not InStock. The value preorder_until in the products table tells which ones they are.",
    reason: "Google suspended our product listings for a week over chairs marked as in stock.",
  },
  {
    kind: "pitfall",
    situation:
      'The product feed is rejected by Google Merchant Center with "Missing value [gtin]" for the handmade products.',
    guidance:
      "Handmade pieces have no barcode number. Send identifier_exists with the value no for them. Never fill in an invented or repeated number, and do not reuse our own sku for it.",
    reason: "Invented numbers matched another shop's products and showed their photos on our ads.",
  },
  {
    kind: "pitfall",
    situation:
      'Qualquer comando que abre o banco para com "No such built-in module: node:sqlite" logo na primeira linha.',
    guidance:
      "O terminal está com um Node antigo. Rode nvm use na raiz do projeto, que lê a versão do .nvmrc, e tente de novo. Não instale outro pacote de SQLite nem mude os imports.",
    reason: "Trocar a biblioteca consertou uma máquina e quebrou o comando em todas as outras.",
  },
  {
    kind: "project_fact",
    situation:
      "Adding up revenue in euros for finance when gift cards were sold or used in that period.",
    guidance:
      "Selling a gift card is not revenue yet; it counts when somebody pays with it. Leave the sale of the card out of the sum and count the full value of the order that was paid with it.",
    reason: "December looked record-breaking and had to be corrected after the tax return.",
  },
  {
    kind: "preference",
    situation:
      "Writing the What's New text that people see in the App Store and on Google Play for an app update.",
    guidance:
      "Two or three plain sentences about what people can do now, with the most useful one first. No version numbers, no internal names, and no line about bug fixes and improvements.",
    reason: "The person thinks nobody reads the usual text and wants to be proud of this one.",
  },
  {
    kind: "pitfall",
    situation:
      "A release tag was pushed by a GitHub workflow, but the deploy workflow that listens for tags never started.",
    guidance:
      "Tags pushed with the built-in GITHUB_TOKEN do not start other workflows. Start the deploy by hand with gh workflow run deploy.yml and the tag. Do not delete the tag and push it again.",
    reason: "Moving the tag twice left staging and production on different builds of one release.",
  },
  {
    kind: "preference",
    situation:
      "Ao planejar uma mudança grande nos dados de produção, como dividir uma tabela ou trocar o formato dos endereços.",
    guidance:
      "Escreva passos numerados, cada um com o tempo previsto e o modo de voltar atrás. Deixe claro a partir de qual passo não há mais volta e proponha uma terça-feira de manhã.",
    reason: "A pessoa quer poder parar no meio sem ligar para ninguém, e segunda é dia de pico.",
  },
  {
    kind: "project_fact",
    situation:
      "Working out the weight of a parcel, for instance to choose the carrier's price band for a heavy order.",
    guidance:
      "weight_grams in products is the bare item. Add the box from data/packaging.json, which is up to 900 grams for glass. The carrier rounds up to the next full kilo, so 5.1 kg is billed as 6.",
    reason: "We paid extra on almost every parcel of vases until the box was counted.",
  },
  {
    kind: "correction",
    situation:
      "Showing the breadcrumb of a product or category page on a phone, where the full path does not fit.",
    guidance:
      "Show a single link back to the parent category with an arrow in front. Do not let the path wrap to a second line or scroll sideways; the full path stays on wider screens and in the structured data.",
    reason: "On small phones the path pushed the price of the product below the fold.",
  },
  {
    kind: "pitfall",
    situation:
      "A link that jumps to a part of the page, such as the reviews, stops with the heading hidden behind the top bar.",
    guidance:
      "Give the target scroll-margin-top with the height of the bar, from the variable --header-height. Do not scroll by script and do not add an empty element above the heading.",
    reason: "The empty elements were read out by screen readers and broke the spacing in print.",
  },
  {
    kind: "preference",
    situation:
      "Adding a small animation as feedback, for example when a product goes into the cart or a filter opens.",
    guidance:
      "Fade or move it for 150 milliseconds at most, and only once. Skip bounces, confetti and anything flying across the screen, and show the end state directly when reduced motion is set.",
    reason:
      "The person gets dizzy from large movements and switched off the last one within a day.",
  },
  {
    kind: "correction",
    situation:
      "Ao ajustar a largura ou o espaçamento de botões e abas que mudam de texto conforme o idioma da loja.",
    guidance:
      "Não fixe a largura em pixels. Deixe o botão crescer com o texto, com um mínimo, e confira em alemão a 320 pixels, onde In den Warenkorb legen ocupa duas linhas.",
    reason: "O botão de compra aparecia cortado para todos os clientes da Alemanha e da Áustria.",
  },
  {
    kind: "project_fact",
    situation:
      "Adding hreflang links or building the address of the same page in another language.",
    guidance:
      "Brazilian Portuguese lives under /br, not /pt or /pt-br, but its hreflang value is pt-BR. English has no prefix and is also the x-default. Take the prefixes from src/i18n/paths.js.",
    reason: "Links to /pt-br went to a missing page, and Google dropped the Brazilian shop.",
  },
  {
    kind: "pitfall",
    situation:
      "Naming a helper file in the scripts folder something like test-email.js or test-printer.js.",
    guidance:
      "node --test picks up any file whose name starts with test- and runs it, wherever it is. Call it try-email.js or check-printer.js, so that a test run does not carry out what the script does.",
    reason: "Each test run printed a real label in the warehouse until the file got another name.",
  },
  {
    kind: "preference",
    situation:
      "Ao rodar no banco de produção uma importação ou um script que altera muitos produtos de uma vez.",
    guidance:
      "Rode primeiro em modo de simulação e mostre quantas linhas mudam e cinco exemplos de antes e depois. Só grave em produção depois do sim, mesmo que o pedido original já fosse para rodar.",
    reason: "Uma importação zerou os preços de uma marca inteira em uma sexta à noite.",
  },
  {
    kind: "project_fact",
    situation:
      "Processar o arquivo de estoque que o fornecedor de têxteis manda toda terça, stock-textiles.csv.",
    guidance:
      "O arquivo é sempre completo: produto que não aparece nele está esgotado no fornecedor e deve ficar com zero. O do fornecedor de luminárias é o contrário, traz só o que mudou.",
    reason: "Continuamos vendendo por um mês toalhas que tinham sumido da lista sem aviso.",
  },
  {
    kind: "project_fact",
    situation:
      "Looking at the list of products that are almost sold out, or changing who gets an alert about them.",
    guidance:
      "Products with made_to_order set always have a stock of 0 and are not sold out; the workshop builds them on demand. Leave them out of alerts and never hide them from the shop for lack of stock.",
    reason: "The oak tables, our best earners, were offline for a weekend because of this.",
  },
  {
    kind: "correction",
    situation:
      "Ao mudar a moderação das avaliações de produtos ou decidir quais delas aparecem primeiro na página.",
    guidance:
      "Mostre as mais recentes primeiro, com qualquer nota. Só esconda avaliações com dados pessoais ou insultos, e registre o motivo. Não ordene pela nota nem destaque só as de cinco estrelas.",
    reason:
      "Uma cliente percebeu que a crítica dela tinha descido para o fim e reclamou em público.",
  },
  {
    kind: "pitfall",
    situation:
      "Changing the shape of the cart that is saved in the visitor's browser under the key cart_v2.",
    guidance:
      "Old carts stay in browsers for up to 90 days. Save the new shape under cart_v3 and convert a cart_v2 when one is found. Reading an old cart with the new code leaves the cart page blank.",
    reason:
      "The blank page never appeared in tests, because those always start with an empty cart.",
  },
  {
    kind: "preference",
    situation:
      "Ao rascunhar a resposta do suporte para um cliente que reclama de atraso ou de produto danificado.",
    guidance:
      "Peça desculpa uma vez só, diga o que já foi feito e quando ele terá notícia de novo. Ofereça a solução direto, sem pedir foto se o valor for menor que 30 euros, e assine como equipe da loja.",
    reason: "Os rascunhos longos eram cortados à mão, e pedir foto irritava mais do que ajudava.",
  },
  {
    kind: "correction",
    situation:
      "Comparing email addresses at login, at sign-up or when linking a guest order to an account.",
    guidance:
      "Trim the address and compare it in lower case, but store and show it as the customer typed it. Do not remove a part after a plus sign or dots, since those can be different mailboxes.",
    reason: "Phones capitalise the first letter, and people ended up with a second account.",
  },
  {
    kind: "project_fact",
    situation:
      "Building a list of orders for the warehouse to pack, or changing which orders are included in it.",
    guidance:
      "An order can be paid and still have review_state set to held, when the fraud check wants a person to look at it. Those must not be packed; they are released by support or cancelled within a day.",
    reason: "Four expensive lamps were sent out on stolen cards while the check was still open.",
  },
  {
    kind: "pitfall",
    situation:
      "Os acentos somem ou viram quadrados na guia de remessa em PDF, embora apareçam certos na tela.",
    guidance:
      "A fonte padrão do gerador de PDF não tem todos os caracteres. Registre a Inter de assets/fonts antes de escrever o texto. Não tire os acentos do nome nem do endereço para contornar.",
    reason: "Um pacote para Łódź voltou porque a cidade saiu impressa como dois quadrados.",
  },
  {
    kind: "project_fact",
    situation:
      "Adding code or a package to the product page, or finding out why its script file has grown.",
    guidance:
      "The page may load at most 90 kB of compressed JavaScript. npm run bundle:size prints the current total and the largest parts; CI checks the same limit and fails above it, so look before pushing.",
    reason: "Every extra 50 kB cost measurable sales on slow phones in last year's comparison.",
  },
  {
    kind: "preference",
    situation:
      "Reporting whether a change made a page of the shop faster, with numbers from before and after.",
    guidance:
      "Give the median of five runs on a throttled phone profile, before and after, in a single line. Say so plainly when the difference is within the noise, and do not quote a Lighthouse score.",
    reason: "The scores jumped by ten points between runs, and the person stopped trusting them.",
  },
  {
    kind: "preference",
    situation:
      "Ao precisar de um ícone em uma tela nova, como um caminhão para o envio ou um presente para o vale.",
    guidance:
      "Procure antes em src/icons, que tem uns 80, todos com traço de 1,5 e cantos redondos. Se faltar, peça à pessoa em vez de desenhar um ou usar emoji, e siga sem ícone até lá.",
    reason: "Ícones de três origens diferentes deixaram a página da conta com cara de remendo.",
  },
  {
    kind: "pitfall",
    situation:
      "An SVG icon is cut off or no longer scales after running the optimiser over the icons folder.",
    guidance:
      "The optimiser drops the viewBox when width and height match it. Turn removeViewBox off in svgo.config.js and optimise again from the original file; adding overflow: visible only hides it on some pages.",
    reason: "Half of the payment icons were cropped on high-resolution phones after such a run.",
  },
  {
    kind: "project_fact",
    situation:
      "Setting the picture that appears when somebody shares a link to the shop in a chat or on social media.",
    guidance:
      "og:image needs a PNG or JPG of 1200 by 630 pixels with its full address. SVG and WebP are ignored by several chat apps. Keep the product in the middle, since some apps crop it to a square.",
    reason: "Shared links to the autumn collection showed a grey box instead of the blankets.",
  },
  {
    kind: "correction",
    situation:
      "Updating the steps in the README that explain how to set up the shop on a new computer.",
    guidance:
      "Try them in a fresh clone in another folder, from the first line to the open shop, before saying they work. Mention what the person must be given by somebody else, such as the .env file.",
    reason: "A new colleague lost a day on a step that only worked with leftovers of an old setup.",
  },
  {
    kind: "preference",
    situation:
      "Taking or replacing a screenshot for a help centre page, such as the one on tracking a parcel.",
    guidance:
      "Capture the phone layout with the sample customer from the seed data, cropped to the part being explained. Mark nothing with arrows or circles; say in the text where to tap instead.",
    reason: "Marked desktop screenshots were unreadable on phones, where most people open help.",
  },
  {
    kind: "preference",
    situation:
      "Ao abrir um chamado para um problema encontrado de passagem, que não faz parte da tarefa em andamento.",
    guidance:
      "Escreva no título o que o cliente percebe, e no texto como repetir e quantos pedidos são afetados. Não sugira prioridade nem prazo e não junte dois problemas em um chamado.",
    reason: "A pessoa decide a ordem toda quinta e precisa entender cada chamado em segundos.",
  },
  {
    kind: "correction",
    situation:
      'Changing the "view as customer" mode, which the support team uses to see the shop the way one customer sees it.',
    guidance:
      "Keep the mode read-only: hide the pay and save buttons and refuse writes on the server as well. When something must be changed for a customer, it is done in the admin, under the name of the employee.",
    reason: "An order placed by mistake in this mode was charged to the card of the customer.",
  },
  {
    kind: "project_fact",
    situation:
      "Being asked to adjust a sentence in the terms, the privacy page or the imprint of the shop.",
    guidance:
      "The lawyer has to approve the wording of these pages first. Prepare the change as a draft pull request with the old and the new sentence, and raise the date at the top only once it is approved.",
    reason: "A well-meant simplification of the returns clause led to a formal warning.",
  },
  {
    kind: "project_fact",
    situation:
      "Limpar pedidos sem pagamento ou mexer na tarefa que cancela sozinha os pedidos abandonados.",
    guidance:
      "Quem paga por Multibanco tem três dias para usar a referência, e o pedido fica pending até lá. Só cancele depois de payment_expires_at; no cartão, esse prazo é de 30 minutos.",
    reason: "Pedidos eram cancelados à noite, e o dinheiro chegava na manhã seguinte sem destino.",
  },
  {
    kind: "pitfall",
    situation:
      'Tests that pass one by one fail now and then together with "no such table: orders" in a different file each time.',
    guidance:
      "Test files run at the same time and share db/shop.sqlite, which one of them resets. Open the database with :memory: in the test that fails. Turning off parallel runs hides it and doubles the time.",
    reason: "The failure was taken for a CI hiccup and restarted by hand for two months.",
  },
  {
    kind: "correction",
    situation:
      "Running failed background jobs again after an outage, from the list of failed jobs in the admin.",
    guidance:
      "Pick only the jobs that failed during the outage, and check for each kind whether a part of it was already done. Do not use the retry-all button, because the list also holds old failures.",
    reason: "Retrying everything sent 400 customers a second email about parcels from the spring.",
  },
  {
    kind: "preference",
    situation:
      "There are several sensible ways to lay out a new page or section and the person has not chosen one.",
    guidance:
      "Build the two that differ most and show both at phone width with real products. Say which one you would take and why in one sentence, rather than describing the options in words.",
    reason: "The person decides quickly from pictures and hardly at all from descriptions.",
  },
  {
    kind: "correction",
    situation:
      "Ao mexer nos filtros da lista de produtos, por exemplo para acrescentar material ou faixa de preço.",
    guidance:
      "Guarde os filtros escolhidos no endereço da página, e não só na memória. O botão voltar deve desfazer o último filtro, e um link copiado deve abrir a mesma lista.",
    reason: "Quem abria um produto e voltava perdia todos os filtros e desistia da busca.",
  },
];
