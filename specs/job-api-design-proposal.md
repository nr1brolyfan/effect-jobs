# effect-jobs — projekt API, wykonania i integracji z Drizzle

**Status: propozycja projektowa i zapis badań, 29 grudnia 2026.** Dokument zbiera
ustalenia z projektowania API od zera. Przykłady TypeScript ilustrują docelowy
kształt, pomijają importy i lokalne definicje domenowe. Nazwy, subpathy, typy
pomocnicze i wartości domyślne wymagają jeszcze zatwierdzenia. Przykład kodu
nie oznacza, że dana funkcja jest dostępna w wydanej bibliotece.

Odwołania do decyzji D1–D8 w tekście dotyczą
[wersji sprzed przebudowy](https://github.com/nr1brolyfan/effect-jobs/blob/ebe1ae9956c9b8f4256440cd9fea120ab1f99871/specs/architecture-decisions.md).
Implementację alpha.7 opisano w [kontrakcie wykonania](execution.md),
[aktualnych decyzjach D1–D8](architecture-decisions.md),
[kontrakcie core](core-contract.md), [kontrakcie PostgreSQL](postgresql-jobs.md),
[polityce retry](retry-policy.md) i [kwalifikacji Drizzle](drizzle-compatibility.md).
Są też odrębne dokumenty o [operacjach](operator-contract.md),
[historii prób](postgresql-attempt-history.md), [kontrakcie parent–child](parent-child-flows.md)
i [kwalifikacji wydania](release-qualification.md). Ten dokument nie zmienia
eksportów, migracji, uprawnień, gwarancji wydania ani wersji zależności w repozytorium.

## Spis treści

1. [Kierunek i granice](#1-kierunek-i-granice)
2. [Kontrakt, handler i producent](#2-kontrakt-handler-i-producent)
3. [Grupy, moduły i deployment](#3-grupy-moduły-i-deployment)
4. [Transakcje i tożsamość](#4-transakcje-i-tożsamość)
5. [Run i cykl życia](#5-run-i-cykl-życia)
6. [Czas, retry i odzyskiwanie](#6-czas-retry-i-odzyskiwanie)
7. [Powtarzalne zadania](#7-powtarzalne-zadania)
8. [Przydział zasobów](#8-przydział-zasobów)
9. [Rywalizacja workerów i lease](#9-rywalizacja-workerów-i-lease)
10. [Parent i children](#10-parent-i-children)
11. [Effect Workflow i Alchemy](#11-effect-workflow-i-alchemy)
12. [Architektura i wymienność](#12-architektura-i-wymienność)
13. [Profile uruchomienia](#13-profile-uruchomienia)
14. [Drizzle i PostgreSQL](#14-drizzle-i-postgresql)
15. [Domyślne ustawienia](#15-domyślne-ustawienia)
16. [Operacje, dane i obserwowalność](#16-operacje-dane-i-obserwowalność)
17. [Plan i kryteria akceptacji](#17-plan-i-kryteria-akceptacji)
18. [Badania sterowników](#18-badania-sterowników)
19. [Otwarte decyzje i źródła](#19-otwarte-decyzje-i-źródła)

## 1. Kierunek i granice

**Wybrany kierunek: B, spec-first.** Jeden typowany kontrakt można importować
w API, workerze, aplikacji administracyjnej i testach. Implementacja jest
osobnym Effectem. Wzorcami ergonomii są `HttpApi`, `Rpc` i `Effect.fn`.

| Rozważany wariant | Co zachowujemy | Koszt, którego chcemy uniknąć |
| --- | --- | --- |
| A: `Job.make` razem z `run` | mały przykład w jednym pliku, inferencja | import handlera, np. Chromium lub modułów Node, przez producenta na Workers |
| B: kontrakt i `handle` | niezależne paczki i wdrożenia, typowany input, rezultat i błąd | zbędna rejestracja i generowanie klienta dla jednego joba |
| C: wiadomość do encji, np. `Customer.at(id)` | partycjonowanie, limity i kolejność po kluczu | obowiązek modelowania encji oraz jej stanu dla zwykłego maila |

Publikujemy jeden sposób definiowania, implementowania i zlecania pracy.
Mały projekt zaczyna od `Job` i `Jobs`. Kolejne wymagania dodaje przez opcje,
kompozycję i Layers. Priorytety:

- Effect-native: `Effect`, `Layer`, `Schema`, typed errors, `Scope`, interruption,
  `Clock`, `Duration`, `Stream`, tracing; bez publicznych `Promise`, `async/await`,
  dekoratorów, skanowania plików, własnego DI i globalnego mutable registry.
- Core przenośny między Node, Bun, VPS, kontenerami, Workers i Durable Objects.
  Import nie czyta środowiska, nie tworzy puli i nie uruchamia workera.
- Cloudflare wyłącznie przez Alchemy v2, również lokalnie. Bez konfiguracji
  Wranglera, ręcznej rejestracji bindingów i wymagania Cloudflare Queues.
- Trwały zapis do kolejki w bazie aplikacji. Główna gwarancja produkcji:
  zmiana biznesowa i zlecenie jednostki pracy mają wspólny commit lub rollback.
- Dostarczanie **at-least-once**. Oddzielamy deduplikację zlecenia, uprawnienie do
  zapisu wyniku oraz idempotencję efektu zewnętrznego.
- Na początku wyłącznie warstwy budujące zapytania przez **Drizzle ORM**.
  Projekt zachowuje miejsce na inne ORM i raw SQL. Nie utrzymujemy od razu
  równoległych implementacji. Brak obowiązkowej zewnętrznej kolejki i Redisa.
- Jobs obsługuje trwałe jednostki pracy, planowanie, limity, retry i fan-out/join.
  Replay wieloetapowych procesów, timery, signals i kompensacje dostarcza
  `effect/workflow`. Nie budujemy własnego silnika Temporal ani osobnego `Step`.

## 2. Kontrakt, handler i producent

### Najmniejszy przykład

```ts
const Cleanup = Job.make("Cleanup")
const CleanupLive = Cleanup.handle(() => Effect.log("Cleaning up"))
const HourlyCleanup = Trigger.make("HourlyCleanup", {
  job: Cleanup,
  every: "1 hour"
})

const MainLive = Jobs.worker(CleanupLive, HourlyCleanup)
```

Kompozycja aplikacji dostarcza storage, usługi i wybrany model wykonania.
Worker długowieczny może być uruchomiony przez `Layer.launch` w zakresie
aplikacji. Trigger jest opcjonalny. W kontekście producenta można wykonać
`yield* Cleanup.submit()`. Brak inputu nie wymusza pustego obiektu.

### Typowany kontrakt

```ts
export const GenerateInvoice = Job.make("GenerateInvoice", {
  version: 2,
  input: Schema.Struct({
    orderId: Schema.String,
    tenantId: Schema.String
  }),
  success: Invoice,
  error: InvoiceError
})
```

Kontrakt opisuje stabilną nazwę, wersję, payload, sukces i przewidywalne błędy
domenowe. Aplikacja używa zdekodowanych typów. Na granicach kodujemy,
ograniczamy rozmiar i walidujemy trwałe dane, również wynik i błąd. Wymagania
kodeków pozostają jawne. Własne pola biznesowe należą do inputu; ID, wersja,
producent, routing i numer próby należą do koperty i stanu wykonania.

```ts
export const GenerateInvoiceLive = GenerateInvoice.handle(
  Effect.fn(function* (input) {
    const orders = yield* Orders
    const invoices = yield* Invoices
    const order = yield* orders.get(input.orderId)
    return yield* invoices.generate(order)
  }),
  {
    queue: "billing",
    timeout: "5 minutes",
    concurrency: { limit: 5, key: (input) => input.tenantId },
    retry: Retry.exponential({
      attempts: 5,
      delay: "2 seconds",
      maxDelay: "5 minutes"
    })
  }
)
```

Konfiguracja wykonania należy do instalacji handlera. Producent nie importuje
`Orders`, `Invoices` ani ustawień zasobów. Jeżeli policy lub routing muszą być
znane przy zapisie, aplikacja dostarcza ich wersjonowany opis producentowi.
Worker musi rozumieć zapisane wersje po deploymencie. Zmiana konfiguracji nie
może po cichu zmieniać znaczenia oczekujących zleceń.

### Jedno `submit`

```ts
const run = yield* GenerateInvoice.submit(
  { orderId, tenantId },
  {
    key: `invoice:${tenantId}:${orderId}`,
    delay: "15 minutes",
    priority: 10,
    deadline: endOfMonth,
    metadata: { requestedBy: userId }
  }
)
```

`submit(input, options?)` przyjmuje również sam input. Bez `at` i `delay`
zadanie jest gotowe po commit. `at` to bezwzględny termin UTC; `delay` to
czas względem przyjęcia zlecenia. Typ opcji i walidacja odrzucają podanie obu.
`deadline` ogranicza ważność wykonania. `timeout` ogranicza jedną próbę.
`priority` wpływa na kolejność wyboru, `key` na deduplikację. Metadata ma
określony limit i nie jest automatycznie logowana.

Docelowa inferencja, w uproszczeniu:

```ts
Job<Input, Success, Error>
Handler<Input, Success, Error, Requirements>
Effect.Effect<Run<Success, Error>, SubmitError, Jobs.Client>
```

Kanał `submit` opisuje błąd zlecania. Błąd domenowy handlera dochodzi przy
odbiorze wyniku. Typy odczytu muszą również opisać utratę dostępu, brak
rekordu, wygaśnięcie retencji, cancellation, awarię storage i defect.
`Requirements` handlera nie przechodzi na klienta. Handler nie dostaje
lease tokena, DB z samego faktu uruchomienia ani prawa do ręcznego ACK.

## 3. Grupy, moduły i deployment

```ts
const VideoJobs = Jobs.make("Video").pipe(
  Jobs.add(ProcessVideo),
  Jobs.add(ProcessClip),
  Jobs.add(MergeVideo)
)
const BillingJobs = Jobs.make("Billing").pipe(Jobs.add(GenerateInvoice))
const AppJobs = Jobs.make("App").pipe(
  Jobs.add(VideoJobs),
  Jobs.add(BillingJobs),
  Jobs.add(Cleanup)
)

const VideoLive = VideoJobs.handlers(ProcessVideoLive, ProcessClipLive, MergeVideoLive)
const BillingLive = BillingJobs.handlers(GenerateInvoiceLive)
const ApiLive = Jobs.client(AppJobs)
const VideoWorkerLive = Jobs.worker(VideoLive)
const BillingWorkerLive = Jobs.worker(BillingLive, CleanupLive)
```

Grupa służy do kompozycji i sprawdzania kompletności. Typy powinny wychwycić
braki, duplikaty, błędy wejścia/wyjścia i niezaspokojone wymagania; dynamiczne
konfiguracje wymagają walidacji przy starcie. Worker może świadomie instalować
tylko swoją grupę. Konieczna jest zgodność katalogu producenta z routingiem.

Przykładowy układ: `packages/contracts`, `apps/api` na Workers,
`apps/billing-worker` na VPS, `apps/media-worker` w kontenerze,
`apps/notifications` na Workers i `infra/alchemy.run.ts`. Mały projekt może
użyć jednego pliku i jednego procesu.

| Moduł logiczny | Rola |
| --- | --- |
| `Job` | deklaracja, implementacja, `submit`, `children`, kontekst próby |
| `Jobs` | katalog, klient, worker, opcjonalna administracja |
| `Run` | identyfikator, wynik, status, postęp, zdarzenia i operacje |
| `Retry` | trwałe decyzje ponawiania |
| `Trigger` | statyczne i dynamiczne harmonogramy |
| `Policy` | opcjonalne współdzielone limity kilku handlerów |
| `WorkflowJob` | opcjonalny adapter do `effect/workflow` |
| `TestJobs` | pamięć, kontrolowany czas i symulacja awarii |

`effect-jobs/workflow`, `effect-jobs/testing`, `@effect-jobs/postgres`,
`@effect-jobs/sqlite`, `@effect-jobs/drizzle` i `@effect-jobs/alchemy` były
roboczymi nazwami granic. D1 wymaga na start jednej paczki z subpathami
i opcjonalnymi peer dependencies. Osobne paczki i eksport z głównego modułu
pozostają decyzjami wydawniczymi. Import kontraktu ma działać bez drivera,
Alchemy, Drizzle, Node i bindingów Cloudflare.

## 4. Transakcje i tożsamość

### Docelowe użycie z Drizzle

```ts
const createOrder = Effect.fn(function* (input: CreateOrderInput) {
  const db = yield* Database
  return yield* db.transaction((tx) =>
    Effect.gen(function* () {
      const [order] = yield* tx.insert(orders).values(input).returning()
      const invoice = yield* GenerateInvoice.submit({
        orderId: order.id,
        tenantId: order.tenantId
      })
      yield* SendConfirmation.submit({ orderId: order.id })
      return { orderId: order.id, invoiceJobId: invoice.id }
    })
  )
})
```

To **kandydat do kwalifikacji**, nie zmiana zatwierdzonej ścieżki D6.
Docelowo nie przekazujemy `tx` do każdego joba. Aplikacja otwiera transakcję.
Operacje zapisują zamówienie, job faktury i job wiadomości na jednej sesji.
Do commit wszystkie trzy zapisy i otrzymany uchwyt są prowizoryczne. Inny
worker widzi je dopiero po commit. Rollback usuwa wszystkie trzy. Nie czekamy
na `run.await` wewnątrz transakcji producenta.

```text
BEGIN → orders + jobs + dane deduplikacji + opcjonalne powiadomienie
  ├─ COMMIT potwierdzony → worker może przejąć pracę
  ├─ ROLLBACK potwierdzony → brak zlecenia i zmiany domenowej
  └─ odpowiedź utracona → wynik nieznany → uzgodnienie po tożsamości
```

- To bezpośrednia transactional job queue. Tabela jobs pełni rolę trwałej
  kolejki. Nie wprowadzamy dodatkowej ścieżki `outbox → relay → broker`.
- Ten sam URL, typ ORM lub serwer nie dowodzi wspólnej transakcji. Potrzebne
  są ta sama instancja klienta, aktywny kontekst Effect, połączenie i transakcja.
  Nie tworzymy drugiej puli, niezależnego commit ani fallbacku na inny driver.
- Obcy, nieaktywny lub zakończony kontekst należy odrzucić przed zapisem.
  Nie zatrzymujemy transakcji poza zakresem właściciela ani w odłączonym fiberze.
  Konflikt integralności nie może pozwolić na częściowy commit po złapaniu błędu.
- W rozmowie pojawiło się automatyczne otwieranie transakcji przy samodzielnym
  `submit`. D6 rozdziela jawny standalone i obowiązkową aktywną transakcję.
  Do rozstrzygnięcia: jedno `submit` z jawnie wybranym trybem klienta lub
  zakresem aplikacji. Brak kontekstu nie może sam włączyć standalone.
- Właściciel transakcji decyduje o rollback i uzgodnieniu nieznanego wyniku.
  Timeout, utrata połączenia, przerwanie fibera i brak odpowiedzi COMMIT nie
  stanowią dowodu rollbacku. Po utracie odpowiedzi nie powtarzamy automatycznie
  całej transakcji biznesowej ani zewnętrznego efektu.
- Biblioteka przydziela `run.id`. Klucz semantyczny producenta jest stabilny przy
  powtórzeniu tego samego żądania. Zakres musi uwzględniać klienta/tenant,
  kontrakt i wersję zgodnie z D3. Ten sam klucz z inną treścią oznacza konflikt.
  Unikalność egzekwuje baza; samo wcześniejsze `SELECT` nie wystarczy.
- Dla płatności, wysyłki maila i wywołań HTTP przekazujemy stabilny klucz
  operacji do dostawcy. `run.id` działa między próbami jednego wykonania.
  Przy ręcznym redrive z nowym ID potrzebny może być trwalszy klucz domenowy.

## 5. Run i cykl życia

```ts
const run = GenerateInvoice.run(invoiceJobId)
const status = yield* run.status
const progress = yield* run.progress
const invoice = yield* run.await
```

Uchwyt jest lekki, typowany i odtwarzalny po ID w innym procesie w granicach
retencji oraz uprawnień. Fire-and-forget polega na zignorowaniu uchwytu po
potwierdzeniu produkcji. `await` jest użyteczne w skryptach i testach.
Request HTTP typowo zwraca ID, a klient później pobiera status lub używa SSE.
Przerwanie obserwatora nie oznacza anulowania joba.

| Stan logiczny | Znaczenie i typowe przejścia |
| --- | --- |
| `Scheduled` | termin w przyszłości; po osiągnięciu terminu gotowość |
| `Queued` | gotowy; przejęcie prowadzi do `Running` |
| `Running` | aktywny claim, numer próby; zakończenie, retry, oczekiwanie na dzieci lub utrata lease |
| `Retrying` | utrwalony błąd i termin kolejnej próby |
| `WaitingForChildren` | plan utrwalony; oczekiwanie bez lease i slotu rodzica |
| `PauseRequested` | prośba o zatrzymanie w bezpiecznym punkcie |
| `Paused` | zatrzymane przydzielanie; zachowany powód oczekiwania i termin |
| `CancelRequested` | anulowanie w toku, w tym rozliczanie dzieci |
| `Succeeded` | terminalny sukces z typowanym wynikiem |
| `Failed` | terminalny błąd domenowy lub wyczerpanie policy |
| `Defected` | terminalna awaria z ograniczoną, oczyszczoną diagnostyką |
| `Cancelled` | zakończone anulowanie |
| `Expired` | przekroczona ważność pracy, osobna od usunięcia wyniku przez retencję |

Wcześniejszy ogólny `Suspended` odpowiada zawieszeniu workflow lub konkretnemu
powodowi oczekiwania. Nie wymaga drugiego równoległego stanu w tabeli.
Stan publiczny i fizyczne kolumny nie muszą odpowiadać sobie jeden do jednego.

| Operacja | Proponowana semantyka |
| --- | --- |
| `yield* run.cancel` | zatrzymaj następne próby, poproś o przerwanie aktywnej pracy; ponowienie żądania bezpieczne |
| `yield* run.pause` | wstrzymaj przyszłe przydziały, na działającym jobie poproś o bezpieczne zatrzymanie |
| `yield* run.resume` | wznów `Paused` pod tym samym ID, respektując termin, deadline i zależności |
| `yield* run.reschedule({ at })` | ustaw bezwzględny termin oczekującej pracy |
| `yield* run.reschedule({ delay: "0 seconds" })` | przyspiesz gotowość, zachowując pozostałe ograniczenia |
| `yield* run.retry()` | ręczne ponowienie terminalnego zadania, nowe ID i odnośnik do poprzedniego |
| `yield* run.retry({ children: "failed" })` | odtwórz plan dla nieudanych dzieci, zachowaj dostępne wyniki pozostałych |

Automatyczne retry zachowuje ID. Cancel nie cofa skutków zewnętrznych. Przy
wyścigu cancel/complete Store akceptuje jedną dozwoloną zmianę pod warunkiem
aktualnego ownership; drugiej stronie oddaje rzeczywisty stan lub typowany
konflikt. Operacje administracyjne nie wskrzeszają terminalnego rekordu.

### Kontekst i postęp

```ts
const ImportLive = Import.handle(
  Effect.fn(function* (input) {
    const run = yield* Job.Current
    const importer = yield* Importer
    for (const page of input.pages) {
      yield* run.checkCancellation
      yield* importer.process(page)
      yield* run.progress({ completed: page.index + 1, total: input.pages.length })
    }
  })
)
```

`Job.Current` jest propozycją ergonomii. Alternatywa z rozmowy to jawny kontekst
handlera, np. `(input, run)`; D2 przewiduje `{ payload, context }`. Do publicznego
API należy wybrać jeden wariant. Postęp jest obserwacją, nie checkpointem stosu.
Wznowienie od strony importu wymaga trwałego kursora, osobnych dzieci lub workflow.
Zawieszenie dowolnego Effecta i przeniesienie jego stosu między workerami nie
wchodzi w zakres. Pauza może pozwolić aktualnej próbie dokończyć pracę.

`run.events` i `run.children` to proponowane `Stream`. Po reconnect odczyt od
cursora jest możliwy w granicach retencji; zbyt stary cursor wymaga odświeżenia
stanu. Statusy nadają się do `Match` po `_tag`. Dostęp do ID nie zastępuje
autoryzacji tenanta.

## 6. Czas, retry i odzyskiwanie

Zwykły `Effect.retry` z `Schedule` nadaje się do lokalnych krótkich prób.
Stan dowolnego `Schedule` może zawierać usługi i nie musi być serializowalny.
Trwałe retry zapisuje decyzję, zwalnia zasoby i pozwala innej invokacji
podjąć pracę po restarcie, deploymencie lub eviction.

```ts
const providerRetry = Retry.exponential({
  attempts: 5,
  delay: "10 seconds",
  factor: 2,
  maxDelay: "1 hour",
  jitter: true
}).pipe(
  Retry.while((error: ProviderError) =>
    error._tag === "RateLimited" || error._tag === "Unavailable"
  )
)
```

Pozostałe konstruktory tej samej policy: `Retry.none`,
`Retry.immediate({ attempts: 3 })`, `Retry.fixed({ attempts: 3, delay: "30 seconds" })`.
W przykładach `attempts` obejmuje pierwszą próbę. Różnice względem istniejącego
`maxFinalizedAttempts` i rozliczania awarii wymagają jawnej decyzji.

```ts
const retryAfter = Retry.make((context) => {
  if (context.attempt >= 5) return Retry.stop
  if (context.error._tag === "RateLimited") {
    return Retry.after(context.error.retryAfter)
  }
  if (context.error._tag === "Unavailable") return Retry.after("30 seconds")
  return Retry.stop
})
```

`RetryContext<E>`: `error`, `attempt`, `firstAttemptAt`, `lastAttemptAt` i
`elapsed`. Walidujemy granice, daty, współczynnik i deadline. Funkcja wybiera
decyzję lokalnie. Do bazy trafiają wersja policy, wynik, termin UTC, licznik
i bezpieczna informacja o błędzie. Nie zapisujemy closure; po restarcie nie
losujemy ponownie jittera dla zapisanej próby. Niestandardowe funkcje wymagają
stabilnego powiązania wersji z implementacją.

Przykład bez jittera, pomijając czas samych prób: 12:00:00 → 12:00:10 →
12:00:30 → 12:01:10 → 12:02:30. Po pierwszym błędzie `Retrying`, próba 1,
następny termin 12:00:10. Przejście i zwolnienie lease/permit są atomowe.

| Zdarzenie | Proponowane postępowanie |
| --- | --- |
| Błąd domenowy, np. brak środków | zakończ, chyba że jawna policy rozpoznaje błąd przejściowy |
| Przejściowa niedostępność, 429 | ograniczone retry z backoff, jitter i ewentualnie `Retry-After` |
| Defect | diagnostyka bez sekretów; domyślnie zakończ |
| Worker zniknął, wygasł lease | osobny, ograniczony budżet recovery i uzgodnienie wyniku |
| Utrata odpowiedzi po zapisie | odczytaj stan/receipt i ownership; nie zakładaj, że zapis się nie udał |
| Cancellation | zakończ po rozliczeniu aktywnej pracy, bez automatycznego retry |

`Retry.none` dotyczy błędu handlera. Odzyskiwanie osieroconych prób musi mieć
odrębny limit na wypadek powtarzalnego crasha. Budżety klienta HTTP, joba,
infrastruktury i activity nie powinny mnożyć się niejawnie. Timery retry,
opóźnienia, triggerów, deadline i recovery mogą korzystać ze wspólnego
indeksu terminów. Źródło czasu i marginesy muszą odpowiadać kontraktowi
storage; testy z `TestClock` nie przesuwają zegara serwera PostgreSQL.

## 7. Powtarzalne zadania

Trigger jest odrębnym, trwałym zasobem. Każde wystąpienie ma osobny Run,
własne próby, wynik i historię. Ten sam kontrakt można zlecić ręcznie.

```ts
const WeeklyReport = Trigger.make("WeeklyReport", {
  job: GenerateReport,
  input: { type: "weekly" },
  cron: "0 8 * * MON",
  timeZone: "Europe/Warsaw",
  overlap: "skip",
  missed: "latest"
})

const trigger = yield* Trigger.upsert({
  id: `report:${tenantId}`,
  job: GenerateReport,
  input: { tenantId },
  cron: settings.cron,
  timeZone: settings.timeZone
})
```

- `every: "1 hour"` opisuje interwał; `cron: "0 3 * * *"` z `timeZone` opisuje
  lokalny kalendarz. Wybieramy jedno. Opcjonalne `startsAt`, `endsAt`, `limit`,
  `jitter`. Powiązanie strefy, zmiany czasu DST, pominiętej oraz podwójnej
  godziny i punktu odniesienia interwału wymaga testów.
- `overlap`: `skip` pomija wystąpienie, `allow` pozwala na równoległe,
  `queue` ustawia następne w kolejce, `replace` prosi o anulowanie poprzedniego.
  Przy `replace` trzeba określić, czy nowe czeka na potwierdzenie anulowania.
- `missed`: `skip` pomija zaległości, `latest` zleca ostatnie wystąpienie,
  `catch-up` odtwarza ograniczoną liczbę zaległych wykonań partiami.
- `yield* trigger.pause`, `resume`, `remove`, `nextRun`. Zmiana triggera
  zachowuje historię; anulowanie aktywnego Run jest osobną operacją.
- Stabilne ID triggera i logiczny termin wystąpienia chronią przed duplikatem
  po restarcie. Zapis wystąpienia i przesunięcie kursora wymagają spójnej
  operacji. Jitter nie zmienia tożsamości wystąpienia.

## 8. Przydział zasobów

```ts
const SendEmailLive = SendEmail.handle(sendEmail, {
  concurrency: 10,
  rateLimit: { limit: 100, per: "1 minute" },
  retry: providerRetry
})
const MailWorker = Jobs.worker(SendEmailLive, { capacity: 20 })
```

- `capacity` to lokalna pojemność procesu lub invokacji; `concurrency` to
  maksymalna liczba równoczesnych aktywnych claimów w zakresie koordynacji.
  Pięć replik po 20 slotów i wspólny limit 10 nadal daje 10 aktywnych claimów.
- `rateLimit` określa dozwolone tempo rozpoczynania prób; throttling to reakcja
  na limit. Zatrzymujemy przydział do następnego możliwego terminu bez zajmowania
  workera. Debounce odkłada pracę do ustania nowych zgłoszeń i jest osobną funkcją.
- `rateLimit: { limit: 100, per: "1 minute", algorithm: "token-bucket", burst: 10,
  key: (input) => input.tenantId }`. Fixed window i token bucket różnią się przy
  granicach okna i burstach. Algorytm domyślny wymaga decyzji. Limit zaczętych
  prób powinien jasno uwzględniać retry.
- `concurrency: { limit: 1, key: (input) => input.orderId }` razem z
  `ordering: "fifo"` opisuje serializację per order. Sam limit jeden nie
  zapewnia FIFO. Ustalić wpływ retry, priorytetów i opóźnień na blokowanie klucza.
- `Policy.make("Stripe", { concurrency: 20, rateLimit: { limit: 100, per: "1 second" } })`
  może być współdzielone przez `Charge.handle` i `Refund.handle` przez `policy`.
  Limity dostawcy są wspólne także dla różnych typów jobów.
- Gotowość, cancellation, ownership, rezerwacja slotu i pobranie tokena
  wymagają spójnej decyzji przy claimowaniu. Osobne niezabezpieczone odczyty
  przed `claim` dopuszczają wyścig. Czekające dzieci i rodzice nie zużywają
  slotów. Zwolnienie zasobów sprawdza aktualny claim.
- W jednej bazie PostgreSQL można użyć trwałych permits, liczników i blokad.
  Limit jednej instancji DO nie obejmuje innych instancji. Globalny limit ponad
  shardami wymaga koordynatora i jawnej gwarancji. W dłuższej perspektywie:
  fair scheduling tenantów, backpressure, admission control i ochrona przed
  zagłodzeniem zadań o niskim priorytecie.

## 9. Rywalizacja workerów i lease

**Protokół: claim → execute → settle.** Wybraliśmy ograniczone czasowo prawo
do wykonania z rosnącą generacją. Blokada wiersza trwa tylko przez krótką
transakcję przydziału. Sam visibility timeout pozwoliłby poprzedniemu workerowi
zapisać spóźniony wynik. Trzymanie transakcji przez cały render blokowałoby
połączenie, utrudniało recovery i źle współpracowało z serverless.

1. `store.claim({ workerId, limit: availableCapacity, leaseDuration })` wybiera
   gotowe zadania z odpowiednich kolejek. `Claim` zawiera `runId`, `workerId`,
   `generation`, `attempt`, `leaseUntil`. Generacja rośnie przy każdym przejęciu.
   Numer próby i generacja mają odrębne znaczenie przy odzyskiwaniu awarii.
2. Po commit krótkiej transakcji worker dekoduje dane i uruchamia handler
   poza transakcją claimowania. Kontroluje timeout, interruption i wynik `Exit`.
3. Proponowane `store.renewLease(claim)` działa tylko w trakcie aktywnej pracy.
   Przy 60 s lease i heartbeat co 20 s przejęcie o 12:00:00 wygasa o 12:01:00,
   odnowienie o 12:00:20 przesuwa termin na 12:01:20. Odnawianie jest
   rozszerzeniem wobec stałych leases z D1. Krótkie zadania mogą używać stałego
   lease, jeśli zachowują gwarancje ownership i recovery.
4. `complete`, `fail` lub `scheduleRetry` sprawdzają w jednej operacji ID, owner,
   generację, dozwolony stan i ważność lease. To samo dotyczy heartbeat, postępu,
   tworzenia dzieci i zwalniania permitów. Wynik zeru zmienionych rekordów
   wymaga rozpoznania utraty uprawnienia, konfliktu lub wcześniejszego settlement.
5. Po zniknięciu workera zaplanowane wybudzenie obsługuje wygaśnięcie lease.
   Store odnotowuje utraconą próbę, odzyskuje zasoby i stosuje ograniczoną
   politykę recovery. Przy nieznanym wyniku settlement najpierw uzgadniamy stan.

Przykład: A dostaje generację 1, traci połączenie, o 12:01:00 lease wygasa.
B o 12:01:05 dostaje generację 2. A wraca po dziesięciu sekundach. Jego
`complete` nie może zmienić stanu należącego do B. A otrzymuje `LeaseLost`
lub równoważny wynik. Utrata lease może pozostawić fizycznie działający kod A.
Fencing chroni dane sprawdzające token; zewnętrzny procesor płatności potrzebuje
własnej idempotencji.

### PostgreSQL przez Drizzle

```ts
const candidates = yield* tx
  .select({ id: jobs.id })
  .from(jobs)
  .where(isEligible)
  .orderBy(desc(jobs.priority), asc(jobs.availableAt), asc(jobs.id))
  .limit(capacity)
  .for("update", { skipLocked: true })
```

W tej samej krótkiej transakcji rezerwujemy zasoby, aktualizujemy status,
generację, właściciela i termin oraz odbieramy zaktualizowane rekordy przez
`returning()`. Pusty zbiór kończy przydział. Nie wolno rozdzielić wyboru
i zapisu na dwa niezależne commity. `SKIP LOCKED` omija zablokowane wiersze,
więc ścisłe globalne FIFO nie wynika z `orderBy`. Sprawdzić plany zapytań,
indeksy częściowe, limity batch i selektywność gotowych zadań. Wcześniejsza
wersja z CTE i `UPDATE ... RETURNING` jest punktem odniesienia dla semantyki,
nie drugim adapterem do wdrożenia.

### SQLite i Durable Objects

SQLite serializuje zapisy. W jednej operacji warunkowego update lub krótkiej
transakcji wybieramy kwalifikujące się rekordy, zmieniamy ownership i zwracamy
wynik. SQLite nie wymaga `SKIP LOCKED`. W DO trzeba uwzględnić interleaving
przy asynchronicznym I/O. Wybudzenie do obsługi wygasłych lease musi przetrwać
przerwanie między przydziałem a settlement.

## 10. Parent i children

Cel: jeden parent i wiele zwykłych dzieci. Film o długości 80 s daje 10 klipów
po 8 s. Przy reszcie ostatni klip ma krótszy czas. Każde dziecko ma własny
Run, kolejkę, historię, retry, lease i wynik.

```ts
const ProcessClip = Job.make("ProcessClip", {
  input: Schema.Struct({
    videoId: Schema.String,
    index: Schema.Int,
    startMs: Schema.Int,
    durationMs: Schema.Int
  }),
  success: ProcessedClip,
  error: ClipProcessingError
})
const ProcessVideo = Job.make("ProcessVideo", {
  input: Schema.Struct({ videoId: Schema.String, durationMs: Schema.Int }),
  success: Schema.Array(ProcessedClip),
  error: VideoProcessingError
})
const ProcessClipLive = ProcessClip.handle(processClip, {
  queue: "video",
  timeout: "10 minutes",
  retry: Retry.exponential({ attempts: 5, delay: "10 seconds" })
})
const ProcessVideoLive = ProcessVideo.handle(
  Effect.fn(function* (input) {
    const clips = splitVideo(input, 8000)
    return Job.children(ProcessClip, {
      inputs: clips,
      concurrency: 10,
      failure: "wait-all"
    })
  })
)
```

`Job.children` zwraca **terminalny plan handlera**, bez oczekiwania na dzieci
w pamięci. Zakończenie planowania nie kończy parenta. Worker utrwala plan,
zwalnia lease i slot, rodzic przechodzi do `WaitingForChildren`. Nie uruchamiamy
po join dalszego dowolnego kodu tej samej funkcji. Prosty wynik można zebrać
przez trwałą agregację. Proces z kolejnymi etapami należy do workflow.

```ts
const run = yield* ProcessVideo.submit({ videoId: "video-123", durationMs: 80000 })
const clips = yield* run.await
```

`clips` ma kolejność wejścia niezależnie od kolejności zakończenia. Status może
zawierać np. `total: 10, completed: 6, failed: 0, running: 2, pending: 2`.
Licznik aktualizujemy raz na terminalny wynik dziecka. Przy duplikatach i
restartach join nie może ruszyć ponownie.

| Policy | Kiedy rozliczyć rodzica |
| --- | --- |
| `wait-all` (domyślna) | po wszystkich terminalnych wynikach; błąd dowolnego dziecka przekłada się na błąd parenta |
| `fail-fast` | pierwszy terminalny błąd zatrzymuje planowanie, zleca anulowanie pozostałych, a rozliczenie uwzględnia aktywne dzieci |
| `collect` | po wszystkich wynikach; zwraca typowany wynik każdego dziecka, łącznie z błędami |

`collect` musi zmienić kontrakt sukcesu. Inne policy wymagają jawnego mapowania
błędu dziecka do błędu rodzica. Określić zachowanie przy anulowaniu, wygaśnięciu
i pustym planie. Domyślna kaskada cancel blokuje nowe dzieci, anuluje oczekujące,
prosi o przerwanie aktywnych, zachowuje ukończone wyniki i rozlicza parenta.
Pauza blokuje przydziały kolejnych dzieci.

### Spójność i skala

- Jedno storage i jedna granica transakcyjna dla planu i join, także jeden
  obiekt w DO SQLite. Kolejki i procesy wykonawcze mogą się różnić.
- Stabilne ID planu i pozycja lub klucz dziecka, unikalność i trwała informacja
  o zakończeniu rejestracji. Nie kończymy parenta dla częściowo zapisanego planu.
  Settlement dziecka i zapis gotowości join mają wspólny commit.
- Duże zbiory: trwały manifest, stronicowanie, ograniczona liczba aktywnych
  dzieci, możliwość wznowienia rejestracji. Duże artefakty w R2 lub innym
  storage, w wyniku referencje albo podsumowanie. Nie materializować miliona
  wyników w pamięci. Zagnieżdżanie wymaga limitu głębokości i ochrony przed cyklami.
- Przy 998 sukcesach i 2 błędach na 1000 klipów `retry({ children: "failed" })`
  ma przetworzyć dwa nieudane. Nowy Run zachowuje pochodzenie i referencje;
  zależne wyniki nie mogą zniknąć przez cleanup. Brak wyniku wymaga jawnego błędu.
- Zestawić z osobną [propozycją dwóch faz](parent-child-flows.md), w której
  jawny collect może obliczać wynik. Nie publikować obu idiomów bez wyboru.

## 11. Effect Workflow i Alchemy

Rozróżniamy trzy potrzeby: stale działający worker, tygodniowy proces z
przerwami oraz pojedyncze wielogodzinne obliczenie CPU. Pierwszą obsługuje
runtime w `Scope`, drugą trwała orkiestracja, trzecią VPS, GPU lub kontener.
Samo zwiększenie `timeout` nie zmieni limitów platformy.

`Workflow.make` deklaruje `payload`, `success`, `error` i `idempotencyKey`.
`Workflows.layer` rejestruje implementację. `Activity.make` zapisuje rezultat
nazwanego kroku, `DurableClock.sleep` zawiesza oczekiwanie, `DurableDeferred`
obsługuje sygnały, `withCompensation` uruchamia rekompensaty w odwrotnej
kolejności. Dla krótkiego trwałego sleep zweryfikować `inMemoryThreshold: 0`.
Kod poza activity może wykonać się ponownie podczas replay. Operacje zewnętrzne
nadal wymagają stabilnych kluczy idempotencji. Wersjonować nazwy i schematy
kroków uwzględniając procesy rozpoczęte przed deployem.

```ts
const PublishVideoLive = Workflows.layer(
  PublishVideo,
  Effect.fn(function* (input) {
    const clips = yield* WorkflowJob.execute("process", ProcessVideo, input)
    const video = yield* WorkflowJob.execute("merge", MergeVideo, { clips })
    const approved = yield* DurableDeferred.await(Approval)
    if (approved) {
      yield* WorkflowJob.execute("publish", Publish, { video })
    }
    return video
  })
)
```

Walidacja płatności i publikacja mogą być activities. Długi fan-out jest jednym
jobem z dziećmi. `WorkflowJob.execute` to **projekt naszego adaptera**:

1. Wyznacz stabilną tożsamość z execution ID, wersji i nazwy logicznego kroku.
2. Zarejestruj trwałe powiązanie oczekiwania i idempotentnie zleć pracę.
3. Zawieś workflow przez durable deferred. Nie blokuj workera w `Activity`
   z `run.await` ani parenta w wyczerpanej puli.
4. Zapamiętaj terminalny wynik i obowiązek powiadomienia razem. Dostarczaj
   sygnał ponownie aż do potwierdzenia, obsłuż duplikat i wynik wcześniejszy
   od rozpoczęcia oczekiwania. To osobny problem dostarczenia sygnału między
   systemami, niezależny od bezpośredniego zapisu do kolejki w bazie.
5. Wznów z typowanym wynikiem. Ustalić propagację cancellation, uprawnienia,
   timeout i uzgadnianie po utracie sygnału. Nie powtarzać niejawnie efektu.

Opcjonalny drugi kierunek: `OnboardUser.handle(WorkflowJob.fromWorkflow(Onboarding))`.
Wymaga mapowania statusów, rezultatów, przerwań i uzgadniania zakończeń.
Niższy priorytet niż uruchamianie joba z workflow.

| Silnik | Znaczenie dla integracji |
| --- | --- |
| `Cloudflare.Workflows.layerDurableObjectEngine()` | klasa DO na workflow, instancja na wykonanie, journal w SQLite, alarmy, sygnały, opcjonalna jurysdykcja; `Workflows.OnResult` po zapisie wyniku, dostarczanie co najmniej raz |
| `Cloudflare.Workflows.NativeEngine` | natywne `step.do`, sleeps i events, widok kroków w Cloudflare; osobne limity CPU, danych i kroków; w badanej wersji brak analogicznego `OnResult`, ograniczenia `raceAll`, odpytywanie child workflow co 5 s |
| Effect Cluster | pool runnerów, trwałe komunikaty i PostgreSQL, możliwość pracy na VPS; sprawdzić wymaganie wspólnej puli dla child workflows |
| Memory | kontrolowane testy bez trwałości po restarcie |

`Workflows.RunWorkflow` daje `start`, `get`, `status`, `result`, `signal`,
`interrupt`. Potrzebuje implementacji udostępnionej w runtime lub przez silnik
kierujący do hosta. Sam import kontraktu nie rejestruje workflow. Nie utożsamiać
`interrupt` z dowolnym `pause/resume`. Limity i możliwości adapterów sprawdzać
na wybranych wersjach; limit platformy może być inny niż timeout w adapterze.

## 12. Architektura i wymienność

```text
kontrakt Job + producent                 runtime wykonawczy
         │                               wake-up → executor
         └──────────────────┬───────────────────┘
                      Jobs Service
                            │
                         Jobs Store
                       /            \
               Queries                Client
         Drizzle ORM na start     sesja i transakcja
                       \            /
                       baza aplikacji
```

| Odpowiedzialność | Granica |
| --- | --- |
| Service | co wolno zrobić: specyfikacja, reguły lifecycle, policy, klasyfikacja błędów, plan dzieci, semantyka deduplikacji |
| Store | co odczytać i utrwalić razem: warunkowe przejścia, audyt, receipts, limity, spójność i konflikty |
| Queries | jak zbudować zapytanie dla dialektu i zmapować dane przez Drizzle |
| Client | jak wykonać: połączenie, pula, izolacja, propagacja kontekstu, rollback, błędy, zakres zasobów |
| Executor | uruchomienie handlera, interruption, odnawianie praw, interpretacja `Exit`, finalizacja |
| Wake-up | kiedy warto sprawdzić stan; powiadomienie jest wskazówką |

Port Store opisuje atomowe operacje, nie generyczny CRUD. Przykładowo
`submit`, `get`, `claim`, `renewLease`, `complete`, `fail`, `scheduleRetry`,
`requestCancellation`, `pause`, `resume`, `reschedule`, rejestracja planu,
settlement dziecka i obserwacja następnego terminu. Wynik `requestCancellation`
może rozróżniać `Cancelled`, `CancellationRequested`, `AlreadyCompleted`
i `NotFound`. Service tłumaczy to na kontrakt użytkownika. Nie implementujemy
wyścigów jako `get` → decyzja aplikacji → bezwarunkowe `update`.

Service nie zna SQL. Przenośny Store nie importuje Drizzle. Konkretny adapter
łączy operacje zapytań z usługą klienta dla danej bazy. Korzystamy z typowanych
builderów i dekodowania ORM. Samo `.toSQL()` nie przenosi mapowania rezultatów
i wszystkich konwersji parametrów. Jeżeli danej operacji nie da się wyrazić
przez wybrany ORM, najpierw opisujemy tę lukę; nie dodajemy po cichu drugiego
sterownika ani implementacji raw SQL.

Preferowany rezultat wymiany: zmiana importu warstwy i dostarczonego klienta
bez zmian w kontraktach i handlerach. Dialekty mają różne gwarancje. Nie
wymuszamy wspólnego interfejsu wszystkich sterowników tam, gdzie brakuje
transakcji, sesji albo odpowiednich operacji. Konfiguracja wymagająca wspólnej
transakcji odrzuca niekompatybilny adapter. Sam typ `SqlClient` nie dowodzi
semantyki integracji ani zamienności obiektów Drizzle.

## 13. Profile uruchomienia

| Profil | Uruchamianie i storage |
| --- | --- |
| Test/hobby | jawny Memory Layer, `TestClock`, brak cichego fallbacku do pamięci |
| VPS SQLite | plik np. `./jobs.sqlite`, lokalny timer, sygnał Effect i okresowy odczyt |
| VPS PostgreSQL | wiele replik, krótki claim, polling, opcjonalny listener na trwałej sesji |
| Workers + PostgreSQL | Alchemy, Hyperdrive, klient na zakres wykonania, bounded drain, zewnętrzne wybudzenie |
| Durable Object SQLite | tabele domenowe i jobs w jednej instancji, lokalna koordynacja, alarm |
| Hybryda | Worker zleca, VPS/FFmpeg/GPU wykonuje, Worker powiadamia; wspólny storage albo jawny transport |

Worker długowieczny działa w zakresie aplikacji z bounded concurrency. Przy
shutdown zatrzymuje nowe przydziały, rozlicza aktywne w budżecie i zwalnia
zasoby. Worker zdarzeniowy wykonuje ograniczoną porcję, utrwala dalszy termin
i oddaje sterowanie. Nie opieramy trwałości na odłączonym fiberze lub `waitUntil`.
Limity czasu wall-clock alarmów DO i konsumentów Queues to w badanej dokumentacji
15 min na invokację. Kroki Cloudflare Workflows mają odrębne limity aktywnego
CPU. Walidować wymagania kolejki przy konfiguracji.

### PostgreSQL: wybudzanie

Źródłem prawdy jest tabela jobs i termin kolejnego zadania lub recovery.
`LISTEN/NOTIFY` może przyspieszyć reakcję długowiecznego workera. Listener
wymaga zarezerwowanej sesji; rozłączenie i pooling transakcyjny mogą uniemożliwić
utrzymanie subskrypcji. Zapewnić naprawczy polling, odczyt po reconnect i termin
wybudzenia niezależny od powiadomień. Nie polegać na trwałym `LISTEN` w Workerze.
Jeżeli ORM nie oferuje kwalifikowanej transakcyjnej ścieżki `pg_notify`, zacząć
od pollingu. Wynik wcześniejszego eksperymentu z SQL opisuje sekcja 18.

### Durable Objects i Alchemy

```text
Tenant A DO                 Tenant B DO
  ├─ orders                   ├─ orders
  ├─ jobs / attempts          ├─ jobs / attempts
  ├─ children / triggers      ├─ children / triggers
  └─ alarm                    └─ alarm
```

Granica instancji jest granicą lokalnej transakcji. Aplikacja wybiera tenant,
user, workspace lub shard. Centralny Jobs DO nie zapisze atomowo danych z
osobnego Tenant DO. Podobnie DO SQLite nie obejmie PostgreSQL ani D1.
Dedykowany obiekt zadań ma sens wyłącznie tam, gdzie nie dzielimy zapisu z
inną bazą lub sam ten obiekt jest właścicielem całej operacji.

Jeden DO ma jeden alarm. Dla retry, delayed jobs, triggers, lease i deadlines
wybieramy najbliższy termin. Dodanie wcześniejszego zdarzenia przesuwa alarm.
Po ograniczonym `processDue()` wyznaczamy `nextWakeUp`, uwzględniając równoległe
zapisy, awarie i zaległości. Dopuszczalny jeden jawny właściciel: adapter albo
scheduler aplikacji multipleksujący terminy. Nie nadpisywać cudzego alarmu.
Trwałość powiadomienia musi być atomowa z zapisem lub mieć niezależną naprawę.

`storage.transactionSync` przyjmuje tylko synchroniczny callback. Zwykły
`drizzle-orm/durable-sqlite` używa tej ścieżki. Dowolny asynchroniczny Effect,
np. kodowanie Schema wymagające usługi, nie mieści się w tym callbacku.
Sprawdzamy osobno `drizzle-orm/effect-sqlite-do` z `@effect/sql-sqlite-do`,
transakcje asynchroniczne SQLite-backed DO lub przygotowanie danych przed
ściśle synchronicznym zapisem. Konieczne są testy typed failure, przerwania
i rollbacku. Nie zakładać obsługi zwykłych SQL `BEGIN`/`SAVEPOINT` przez DO.

Roboczy construct Alchemy `JobsCloudflare.make("Jobs", { handlers })` miałby
rejestrować bindingi, runtime oraz wybudzanie. Dla współdzielonego DO musi
umożliwić osadzenie w istniejącym obiekcie. Konfiguracja zasobów wyłącznie przez
Alchemy. Wcześniejszy wariant `delivery: "queues"` z shardami 64/256 jest
odłożony. Cloudflare Queues dostarcza wiadomości co najmniej raz, ma limity
opóźnienia i retencji, nie udostępnia pełnego lifecycle ani wspólnej transakcji
z SQL. Dodatkowy transport wymagałby trwałego ponawiania publikacji. Redis
wymaga własnego modelu trwałości i nie uczestniczy w transakcji PostgreSQL.
Nie planujemy obu na start.

## 14. Drizzle i PostgreSQL

**Wybrany kandydat do dalszych prób:** Drizzle ORM z preview RC.7 z
[PR 6776](https://github.com/drizzle-team/drizzle-orm/pull/6776), commit
`2d5cc5bb70c47cbba6ce7c9f1a04503073b91caf`, build `0.0.0-preview-2d5cc5b`,
Effect `4.2.2`. Badanie w osobnym katalogu. Nie zastępuje kwalifikacji
ustalonej wersji repozytorium, nie modyfikuje zarejestrowanych migracji.

```sh
bun add --ignore-scripts --exact effect@4.2.2 'https://pkg.pr.new/drizzle-team/drizzle-orm/drizzle-orm@2d5cc5bb70c47cbba6ce7c9f1a04503073b91caf'
```

Pin po SHA unika ruchomego `@6776`. Zapisać integralność faktycznie wybranej
paczki w locku przy ewentualnej adopcji. Po publikacji oficjalnej RC.7 powtórzyć
testy na jej bajtach. W chwili badania RC.7 jest draftem, `drizzle-orm@rc` to
RC.6. Dla narzędzi migracyjnych weryfikować odpowiadający build Drizzle Kit.

| Wejście | Rola i decyzja |
| --- | --- |
| `effect/sql/SqlClient` | kontekst SQL Effect v4, sterowanie transakcją, `afterCommit`, błędy i tracing; bez oddzielnego `@effect/sql` z v3 |
| `drizzle-orm/postgres/effect` | preferowany ORM i wbudowany `DrizzlePostgresClient`; `makeWithDefaults`, `layer`, wspólna instancja klienta i `SqlClient` |
| `drizzle-orm/postgres/effect/cf` | transport dla workerd w preview; izolować od importów Node i od core |
| `drizzle-orm/effect-postgres` | alternatywna integracja ORM na `@effect/sql-pg`; punkt odniesienia przy porównaniu transakcji |
| `@effect/sql-pg` | w 4.2.2 własny protokół, pula, listen, prepared statements i opcjonalny multiplexing; bez zależności runtime od `pg` |
| `@drizzle-team/postgres/effect` | standalone 0.4.4 ma inny tag usługi i zachowanie niż klient dołączony do RC.6 |
| `pg` (node-postgres) | niskopoziomowy driver; wymagałby zarządzania tą samą sesją i adaptera Effect |
| `@alchemy.run/sql/Postgres` | `PostgresLayer` dostarcza `PgClient` i `SqlClient` z jednej puli na execution; alternatywna droga z `@effect/sql-pg` |
| `@alchemy.run/drizzle` | sprawdzona deklaracja peer w beta.88 przypina `drizzle-orm` i Kit do RC.5; nie zakładać wspierania preview |

Wariant wbudowany ma pozwolić na pominięcie bezpośrednich zależności
PostgreSQL od `pg`, `@effect/sql-pg`, `@drizzle-team/postgres`,
`@alchemy.run/sql` i `@alchemy.run/drizzle`. Sama infrastruktura używa Alchemy
i providera Cloudflare. Nie obiecujemy braku zależności przechodnich ani
identycznej listy dla DO SQLite.

```ts
import * as Pg from "drizzle-orm/postgres/effect"

const ClientLive = Pg.DrizzlePostgresClient.layer({ url: databaseUrl })
const DatabaseLive = Layer.effect(Database, Pg.makeWithDefaults())
const AppLive = DatabaseLive.pipe(Layer.provideMerge(ClientLive))
```

`databaseUrl` jest `Redacted`. Warstwy aplikacji i operacje jobs mają
współdzielić jedną instancję `Database` i klienta, wybieranego przed BEGIN.
Nie tworzyć kolejnej puli dla `submit`. Zmiana drivera może wymagać dostosowania
adaptera ORM. Zmiana dialektu zawsze wymaga weryfikacji semantyki. W Workerze
binding Hyperdrive dostarcza connection string w czasie wykonania. Oddzielić
planowanie zasobów od runtime, wyłączyć cache dla obserwacji kolejki i sprawdzić
TLS, prepared statements, pooling, scope i zwalnianie zasobów na końcu requestu.

`batch`, `bulkInsert`, `bulkUpdate` mogą usprawnić tworzenie dzieci. `parallel`
i `pipeline` nie dają atomowego fan-out. Nie wymagać tych rozszerzeń w core.
Przetestować limity parametrów i transakcji, działanie savepointów, codecs
JSONB, UTC, bigint, `NULL`, pola o zmienionych nazwach oraz zachowanie po błędzie.
Migracje są jawne i należą do aplikacji; wybieramy jednego właściciela ich
wykonania. Import i start workera nie wykonują DDL. Zachować stare wersje
payloadów i polityk oraz bajty już zarejestrowanych migracji.

## 15. Domyślne ustawienia

Poniższe wartości są punktem startowym do pomiarów. Nie zastępują obowiązującej
konfiguracji biblioteki i limitów platformy.

| Ustawienie | Propozycja |
| --- | --- |
| `input`, `success`, `error` | `Schema.Void`, `Schema.Void`, `Schema.Never` |
| Wersja, queue, priority | 1, `"default"`, 0; wyższy priorytet pierwszy |
| Termin | od razu po commit, bez domyślnego delay |
| Przejściowe błędy | 3 próby łącznie, exponential backoff z jitterem |
| Błędy domenowe i defects | bez automatycznego retry, diagnostyka dla defect |
| Timeout jednej próby | 5 minut, z walidacją względem platformy |
| Lokalna pojemność workera | 10, niezależna od limitów rozproszonych |
| Lease / heartbeat / recovery | 60 s / 20 s / 3 odzyskania, hipoteza do testów |
| Trigger | UTC, `overlap: "skip"`, `missed: "latest"` |
| Parent | `wait-all`, wyniki w kolejności wejścia, propagacja cancel |
| Wyniki sukcesów i błędów | 24 h i 7 dni; referencje, retencja domenowa i deduplikacja mają pierwszeństwo |
| Tracing / payload logging | tracing przez Effect; treść payloadu domyślnie ukryta |
| Shutdown | graceful drain z ograniczonym budżetem |
| Storage | jawnie skonfigurowany Layer |

## 16. Operacje, dane i obserwowalność

`Jobs.Admin` jako osobny, autoryzowany serwis: `pause("billing")`,
`resume("billing")`, `retry(runId)`, `cancel(runId)` oraz
`runs({ job: GenerateInvoice, status: "Failed" })` jako `Stream`. CLI,
dashboard, SSE i WebSocket powinny korzystać z tych operacji oraz zdarzeń.
Osobno rozróżnić zatrzymanie kolejki, triggera, pojedynczego Run i drenaż
procesu. Operacje ręczne wymagają historii operatora, czasu, przyczyny i wyniku.

Śledzić `Jobs.submit`, `Jobs.execute`, przydział, próby, zależności rodzic–dziecko,
integrację workflow i przyczynę retry. Metryki: queue depth, latency, throughput,
duration, oldest pending, retry/failure rate, wygasłe lease, recovery, zawieszone
procesy, czas oczekiwania na sloty. Unikać identyfikatorów użytkowników jako
etykiet metryk. Logi i błędy nie mogą ujawniać sekretów, payloadów i adresów DB.

Kontrola dostępu per tenant, walidacja przy odczycie, ochrona danych przez
kodeki aplikacji i bezpieczna projekcja błędów zgodnie z D5. Nie przechowywać
dużych filmów w wiadomościach. Referencje R2 również podlegają kontroli
dostępu, retencji i sprzątaniu. Retencja wyniku, historii prób, receiptów,
deduplikacji i artefaktów ma różne cele. Cleanup partiami, dopiero po spełnieniu
warunków terminalności i zwolnieniu referencji przez parent, redrive i workflow.

## 17. Plan i kryteria akceptacji

1. Uzgodnić lifecycle, granice transakcji, kontrakt Store i interpretację
   nieznanych wyników. Zweryfikować Drizzle RC.7 przed zmianą zależności.
2. Spec-first `Job`, `Jobs`, `Run`, input/output/errors, podstawowy executor,
   retry, delay, idempotencja, cancel, storage testowy.
3. PostgreSQL przez Drizzle, następnie DO SQLite przez Alchemy i Drizzle.
   Zweryfikować wspólną transakcję, leases, bounded drain i wybudzanie.
4. Trigger, cron, priority, rate limiting, concurrency, pause/resume,
   planowanie zaległości i koordynacja replik.
5. Parent–child, progress, aggregation, selective retry i duże zbiory.
6. `WorkflowJob.execute`, niezawodne sygnały i anulowanie, potem ewentualnie
   odwrotna integracja i Effect Cluster.
7. Operacje, administracja, diagnostyka, CLI/dashboard, polityki retencji.
   Osobne przyszłe tematy: raw SQL, inne ORM, debounce, bulk submission,
   dead letters, routing, zależności, dodatkowe storage i transporty.

### Wspólny zestaw testów

| Obszar | Co trzeba wykazać |
| --- | --- |
| Kontrakty | inferencja, brak zależności handlera u producenta, błędna wersja, zgodność starszych payloadów i retry po deployu |
| Transakcje | widoczność na jednej sesji i XID, niewidoczność na drugiej przed commit, oba kierunki rollbacku, savepoint, aktywny/obcy/utracony kontekst, konflikt mimo złapania błędu |
| Awarie | przerwanie podczas query i przed commit, zabicie sesji, niedostępność i powrót DB, utrata odpowiedzi po COMMIT, brak replay przy nieznanym wyniku |
| Konkurencja | wiele workerów na jeden rekord, wygasły lease, spóźniony settlement, crash po efekcie, duplikaty, cancel/complete, brak wycieku slotów i połączeń |
| Czas | `TestClock.adjust("3 days")`, trwałe timery, retry po restarcie, DST, overlap, utracony alarm/notify i naprawa |
| Rodziny | pusty plan, częściowy fan-out, awaria przy join, duplikaty zakończeń, rodzic bez slotu, kolejność i retencja, retry tylko nieudanych |
| Workflow | sygnał przed wait, powtórzenie signal, replay, timeout, kompensacja, niespójny lub utracony wynik |
| Platforma | osobne uruchomienia Node i Bun, lokalny workerd, Alchemy, rzeczywiste Hyperdrive i DO w izolowanym stage po zgodzie |
| Wydanie | frozen install, pojedyncza wersja Effect i Drizzle, ścisły audyt deklaracji, import core bez sterowników, migracje i recovery poprzednich wersji |

Testy in-memory mogą oferować `TestJobs.crashWorker()`, `restartWorker()`,
`redeliver(run.id)` i fake mailbox. Symulacje uzupełniamy rzeczywistą bazą.
Sukces testu komponentu nie kwalifikuje kompletnej biblioteki.

## 18. Badania sterowników

### Wcześniejsze eksperymenty w izolacji

PostgreSQL 17.7, Node 24.18.0, Bun 1.4.2, Effect 4.2.2, `@effect/sql-pg`
4.2.2, `@alchemy.run/sql` 2.0.0-beta.88. Osobne, tymczasowe tabele zamówień
i jobów. Celem było sprawdzenie bibliotek pod projektowany adapter.

| Zestaw | Commit / rollback / savepoint | `afterCommit` | izolacja przez `SqlClient.BeginTransaction` |
| --- | --- | --- | --- |
| `@effect/sql-pg` | OK | OK | serializable |
| `drizzle-orm/effect-postgres` RC.6 | OK | OK | serializable |
| `drizzle-orm/postgres/effect` RC.6 | OK | wykonanie wewnątrz transakcji, także przy rollback | read committed zamiast serializable |
| `@drizzle-team/postgres/effect` 0.4.4 | OK | OK | serializable |
| `@alchemy.run/sql/Postgres` z `effect-postgres` RC.5 i RC.6 | OK | OK | serializable |

Jawne `db.transaction(..., { isolationLevel: "serializable" })` działało także
w RC.6. Dla wariantów ORM testowano zewnętrzną transakcję Drizzle i Effect,
insert aplikacji przez ORM, a zapis kontrolny przez współdzielony `SqlClient`.
`pg.notify()` w `@effect/sql-pg` 4.2.2 wysłało powiadomienie mimo rollbacku.
`SELECT pg_notify(...)` w transakcji nie wysłało go po rollbacku, wysłało po
commit. To obserwacja o konkretnej implementacji klienta i sesji.

Test SQL claim: 100 rekordów, 120 prób, concurrency 16, 8 obserwowanych sesji
PostgreSQL, 100 unikalnych przejęć i 0 duplikatów dla czterech klientów
(`@effect/sql-pg`, standalone Drizzle, wbudowany RC.6, Alchemy SQL).

**Preview RC.7, SHA z sekcji 14:** powtórzono na Node i Bun zapis zamówienia
i joba przez Drizzle ORM, zewnętrzne `db.transaction`, insert joba przez
współdzielone `db`, rollback/commit, hook i izolację. Hook po commit, brak
po rollbacku, izolacja `serializable`. Przy 120 próbach na 100 rekordach,
concurrency 16, maksymalnie 8 połączeń: 100 unikalnych przejęć, 0 duplikatów
przez Drizzle `.for("update", { skipLocked: true })` i `update().returning()`
w jednej transakcji. Nie był to benchmark, test fairness ani pełna kwalifikacja.

### Cztery dodatkowe scenariusze — wyniki z 29 grudnia 2026

**Wniosek:** kontynuować prototyp z ORM z preview RC.7. W badanych przypadkach
wspólny zapis działał na PostgreSQL i DO SQLite. Na razie można potwierdzić
lokalny Worker i binding Hyperdrive w trybie dev. Rzeczywista usługa Hyperdrive
wymaga osobnego testu przed rekomendacją dla produkcji.

| Scenariusz | Wynik | Co zostało sprawdzone |
| --- | --- | --- |
| Worker + Hyperdrive przez Alchemy | lokalnie OK; chmura zablokowana | `workerd`, transport `/cf`, binding dev, TCP do lokalnego PostgreSQL, rollback, przerwanie aktywnego SQL i zamknięcie połączeń |
| Interruption transakcji | OK na Node i Bun | obserwator potwierdził działający `pg_sleep`, niewidoczność zapisów, następnie brak aktywnego zapytania i użycie tej samej sesji |
| Recovery po utracie połączenia | OK w opisanych przypadkach | zabicie sesji, odmowa nowych połączeń, przywrócenie dostępu oraz utrata odpowiedzi po zatwierdzeniu |
| Effect Drizzle + DO SQLite | lokalnie OK | dwa zapisy, typed failure, interruption, konflikt unikalności, kolejny request i trwały callback Alchemy |

#### Warunki i odtwarzanie

Eksperyment wykonano w tymczasowym katalogu poza repozytorium. Użyto
`postgres:16.15-alpine` z danymi w tmpfs i portem tylko na loopback,
Node **24.15.0**, Bun **1.4.2**, Effect **4.2.2** i tarballa RC.7 z sekcji 14.
Integralność według tymczasowego locka:
`sha512-1coSwCA6KOXEMvCFkMYBF2PH64f/OSHMqxYNCjwIb876YE3naSelqw0otH+FDHmYJBp61CnYI0VAnkndie8C0w==`.
Nie instalowano preview w projekcie. Testowano biblioteki i proponowany sposób
kompozycji w izolacji. `submit(id)` w eksperymencie był operacją
`db.insert(jobs).values({ id })`, bez implementacji pozostałych reguł `effect-jobs`.

Minimalny model: `orders.id` i `jobs.id` są całkowitymi kluczami głównymi,
`jobs.id` wskazuje na `orders.id`. Uproszczone powiązanie jeden do jednego
pozwala rozpoznać częściowy zapis. To model pomiarowy, nie docelowy schemat.
Przygotowanie tabel i obserwacja `pg_stat_activity` to operacje testowe.
Obie operacje domenowe w badanej transakcji korzystają z Drizzle ORM:

```ts
const submit = (id: number) => db.insert(jobs).values({ id })

const pair = (id: number, afterWrites: Effect.Effect<void>) =>
  db.transaction((tx) =>
    Effect.gen(function* () {
      yield* tx.insert(orders).values({ id })
      yield* submit(id)
      yield* client.afterCommit(Effect.sync(() => hooks.push(id)))
      yield* afterWrites
    })
  )
```

Warianty testowe podstawiają własny Effect po zapisach, w tym typed failure
lub zapytanie kontrolne; należy wtedy uwzględnić ich kanał błędów w typie
`afterWrites`. Istotna właściwość: `submit` zamyka się nad zewnętrznym `db`;
tylko zapis aplikacji używa `tx` z callbacka. `client` jest usługą `SqlClient`
tego samego Layer. W produkcji ważne konsekwencje są zapisami transakcyjnymi.
Lista `hooks` służy wyłącznie do obserwacji.

#### PostgreSQL: przerwanie, utrata sesji i powrót bazy

Dwie oddzielne bazy testowe dla Node i Bun. W każdym procesie jedna instancja
`DrizzlePostgresClient.layer`, `maxConnections: 1`, czasy: connect 1 s,
acquire 2 s, statement 9 s, `reconnect.acquireTimeoutMs: 1200`. Niezależny
obserwator PostgreSQL działał poza pulą badanego klienta.

1. Zapisz parę ID 1 i uruchom `pg_sleep(7)` w tej samej transakcji. Poczekaj
   na `active / PgSleep` z PID badanego klienta. Obserwator ma widzieć 0/0.
   `Fiber.interrupt` zakończył oczekiwanie po ok. 7 ms na Node i 10 ms na Bun.
   Wynik interruption, sesja `idle / ClientRead`, w bazie 0/0, zero hooków.
   Kolejny odczyt przez ten sam Layer i PID zakończył się sukcesem.
2. Dla pary ID 2 w tym samym punkcie wywołaj z sesji kontrolnej
   `pg_terminate_backend` na PID wyłącznie tej testowej sesji. Na obu runtime
   wynik był błędem, sesja zniknęła, stan 0/0, bez hooków. Następny odczyt
   użył nowego PID bez ponownego zbudowania warstwy.
3. W izolowanej bazie wyłącz `ALLOW_CONNECTIONS`, zakończ jej pozostałe
   sesje i spróbuj zapisać osobno ID 3 i 4. Obie próby zakończyły się
   błędem w ograniczonym czasie (razem ok. 1,2 s na każdym runtime).
   Przywróć dostęp także w ścieżce błędu. Stan nadal 0/0. Jawna nowa
   transakcja ID 5 na tym samym kliencie dała 1/1 i dokładnie hook 5.
   To test niedostępności połączeń, nie awarii dysku ani failover klastra.
4. Oddzielny klient przez tymczasowy lokalny proxy TCP. Po obu insertach
   ID 6 wstrzymaj odpowiedzi serwera, zostaw wysyłanie do bazy. Niezależny
   odczyt potwierdził widoczne 2/2 (ID 5 i 6). Zerwij połączenie przed
   odebraniem wyniku COMMIT. Oba runtime otrzymały błąd, hook 6 nie ruszył.
   Odczyt po ID 6 potwierdził jeden job; świeży zapis ID 7 dał 3/3 oraz
   hooki `[5, 7]`. Pokazuje to konkretny przypadek **nieznanego wyniku**:
   brak hooka i błąd klienta współistnieją z trwałym zapisem. Nie ponawiamy
   w ciemno. Po zamknięciu zakresów nie pozostały sesje testowe.

Czasy to pojedyncze obserwacje, bez obietnicy SLA. Powtórzyć też przy
obciążeniu, podczas zewnętrznego przerwania invokacji oraz na docelowym poolerze.

#### Alchemy: Worker z PostgreSQL i Durable Object SQLite

Lokalny stack przez `@alchemy.run/test/Bun` z `dev: true`, `sidecar: false`
i lokalnym stanem. `alchemy`, `@alchemy.run/cloudflare` i `@alchemy.run/test`
**2.0.0-beta.88**, `workerd` **1.20261117.1**, `@effect/sql-sqlite-do`
**4.2.2**. Dwa testy, 12 asercji w rozszerzonym przebiegu, zero błędów.
Po teście Alchemy usunęło lokalne zasoby. Bun zgłosił konflikty peer
dependencies: m.in. część `@distilled.cloud/*` deklaruje Effect `~4.1.7`
przy wybranym 4.2.2, wystąpiło też ostrzeżenie dla `unenv`. Wynik runtime
nie rozstrzyga kompatybilności deklaracji TypeScript ani czystej instalacji
z restrykcyjnym rozwiązywaniem peerów.

- **Worker:** `Cloudflare.Hyperdrive.Connection` z `caching.disabled: true`
  i lokalnym originem, `Cloudflare.Hyperdrive.ConnectBinding`, odczyt
  `yield* binding.connectionString` wewnątrz żądania. Driver
  `drizzle-orm/postgres/effect/cf` ładowany w runtime workerd (zależność
  `cloudflare:sockets` nie ładuje się bezpośrednio w Node). Klient na zakres
  żądania: `maxConnections: 1`, `prepare: false`, `reconnect: false`,
  connect timeout 3 s. Tylko na lokalnym loopback `ssl: false` i dev
  `sslmode: "disable"`. Konfiguracja nie jest wzorcem TLS dla chmury.
- **DO:** `Cloudflare.DurableObjectState` → `state.raw.storage` →
  `SqliteClient.layer({ storage })` → `drizzle-orm/effect-sqlite-do`
  `makeWithDefaults({})`. Przekazanie samego `storage.sql` zamiast pełnego
  storage nie zapewnia obsługi transakcji. Do przerwania użyto bariery
  `Deferred` i `Effect.never`, bez timerów w otwartej transakcji DO.
  Klient Effect ostrzega o ryzyku blokowania timerów w tym zakresie.
- **Obie ścieżki:** po zapisach ID 1 `Effect.fail` dał typed failure i 0/0.
  ID 2: przerwanie fibera po obu zapisach dało interruption i 0/0. ID 3:
  commit, tylko hook 3. Zapis zamówienia ID 4 z próbą duplikatu joba ID 3
  zakończył się błędem i cofnął zamówienie 4. Kolejny request odczytał
  wyłącznie ID 3 w obu tabelach. To test między wywołaniami, bez wymuszonej
  eksmisji DO i bez pełnej kwalifikacji przypadku złapania konfliktu w aplikacji.
- **Aktywny SQL w Workerze:** na ID 9 po dwóch zapisach uruchomiono
  `pg_sleep(8)`. Obserwator widział jeden `PgSleep`. Po 1,5 s przerwano
  fiber. Zakończenie interruption zajęło ok. 3 ms w tym przebiegu. Po odpowiedzi
  0 aktywnych `PgSleep`, żadnego hooka, nadal tylko ID 3, po teardown zero sesji.
- **Dodatkowy wynik DO:** przy inicjalizacji instancji zainstalowano
  `Cloudflare.DurableObjectCallbacks` i `Alchemy.makeCallback("drain", ...)`.
  W obrębie `db.transaction` po wstawieniu joba wykonano
  `wake.schedule(String(id), { after: "1 second", payload: { id } })`.
  Po rollbacku i przerwaniu `getStatus` dla 1 i 2 nie zwróciło oczekujących
  callbacków. Tylko 3 oczekiwał, po alarmie tylko 3 zostawił znacznik w storage.
  To kandydat na atomowe wybudzenie schedulera. Rozważyć stabilny klucz na
  partycję, wyznaczanie minimum bez przesunięcia wcześniejszego terminu
  i idempotentny ograniczony drain. Przy tym wariancie właścicielem alarmu
  pozostaje Alchemy. Nie dublować mechanizmu przez bezpośrednie `setAlarm`.

**Pozostaje otwarte: rzeczywisty Workers + Hyperdrive.** W środowisku testów
brak skonfigurowanego profilu i poświadczeń Cloudflare oraz zatwierdzonego
zewnętrznego testowego originu PostgreSQL. Nie wykonywano zdalnego deploymentu.
Tryb dev korzysta z lokalnej bazy i pomija produkcyjną warstwę Hyperdrive.
Po zgodzie właściciela na jednorazowy stage potrzebne są: testowe konto,
oddzielna dostępna z Cloudflare baza, binding z wyłączonym cache, weryfikacja
TLS i poolingu, te same asercje rollbacku i aktywnego SQL z obserwatorem
po stronie originu, a następnie zniszczenie testowych zasobów i potwierdzenie
braku pozostałych sesji. Nie kierować tych testów na bazę aplikacji.

## 19. Otwarte decyzje i źródła

Do zatwierdzenia po badaniach: dokładny kontrakt transakcyjny D6, jawny tryb
standalone przy jednym `submit`, wersja drivera i sposób uruchomienia na Workers,
obsługa DO SQLite i alarmów, jednolity kontekst handlera, trwała reprezentacja
policy i wyników, retry względem recovery, limit rozproszonej koordynacji,
FIFO przy retry, zasady redrive oraz wybór jednego modelu parent–child.

Źródła zewnętrzne:

- [Alchemy: Effect Workflows](https://alchemy.run/cloudflare/compute/effect-workflows/),
  [Effect Cluster](https://alchemy.run/cluster/workflows),
  [Workflows.ts](https://github.com/alchemy-run/alchemy/blob/main/packages/alchemy/src/Workflows.ts),
  [NativeEngine](https://github.com/alchemy-run/alchemy/blob/main/packages/cloudflare/src/Workflows/NativeEngine.ts),
  [DurableObjectEngine](https://github.com/alchemy-run/alchemy/blob/main/packages/cloudflare/src/Workflows/DurableObjectEngine.ts).
- [Alchemy SQL](https://alchemy.run/sql/effect-sql/postgres),
  [lokalny harness Alchemy](https://alchemy.run/testing/test-harness),
  [DurableObjectCallbacks beta.88](https://unpkg.com/@alchemy.run/cloudflare@2.0.0-beta.88/src/Workers/AlarmCallback.ts),
  [SqliteClient dla DO 4.2.2](https://unpkg.com/@effect/sql-sqlite-do@4.2.2/src/SqliteClient.ts),
  [connection lifecycle](https://alchemy.run/sql/effect-sql/lifecycle),
  [Drizzle i Hyperdrive](https://alchemy.run/cloudflare/data/drizzle),
  [Hyperdrive](https://alchemy.run/cloudflare/data/hyperdrive).
- [DO SQLite](https://developers.cloudflare.com/durable-objects/api/sqlite-storage-api/),
  [alarmy](https://developers.cloudflare.com/durable-objects/api/alarms/),
  [limity Workers](https://developers.cloudflare.com/workers/platform/limits/),
  [limity Workflows](https://developers.cloudflare.com/workflows/reference/limits/),
  [Queues](https://developers.cloudflare.com/queues/reference/delivery-guarantees/).
- [PostgreSQL: SKIP LOCKED](https://www.postgresql.org/docs/current/sql-select.html),
  [NOTIFY](https://www.postgresql.org/docs/current/sql-notify.html),
  [node-postgres: transakcje](https://node-postgres.com/features/transactions),
  [PgClient 4.2.2](https://unpkg.com/@effect/sql-pg@4.2.2/src/PgClient.ts).
- [Drizzle RC.6](https://orm.drizzle.team/docs/latest-releases/drizzle-orm-v1rc6),
  [preview z pkg.pr.new](https://github.com/drizzle-team/drizzle-orm/pull/6776#issuecomment-7420783841),
  [ORM RC.7](https://github.com/drizzle-team/drizzle-orm/blob/2d5cc5bb70c47cbba6ce7c9f1a04503073b91caf/changelogs/drizzle-orm/1.0.0-rc.7.md),
  [driver RC.7](https://github.com/drizzle-team/drizzle-orm/blob/2d5cc5bb70c47cbba6ce7c9f1a04503073b91caf/changelogs/drizzle-postgres/1.0.0-rc.7.md).
  Zgłoszenia: [#6731](https://github.com/drizzle-team/drizzle-orm/issues/6731),
  [#6709](https://github.com/drizzle-team/drizzle-orm/issues/6709),
  [#6717](https://github.com/drizzle-team/drizzle-orm/issues/6717),
  [#6715](https://github.com/drizzle-team/drizzle-orm/issues/6715),
  [#6727](https://github.com/drizzle-team/drizzle-orm/issues/6727).
