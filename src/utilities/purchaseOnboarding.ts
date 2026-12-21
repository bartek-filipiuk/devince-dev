/**
 * What the buyer reads right after paying, and what the seller has to do next.
 * Every paid program gets the default (access is on, set a password, reply to
 * ask). A program whose purchase starts a SERVICE (someone acts after payment)
 * gets its own entry here, so the buyer knows at once what happens and when.
 *
 * ponytail: content-in-code keyed by program slug, like consentKey.ts. Move to
 * a Program field (admin-editable, needs a migration) once there are more than
 * a handful of entries or content changes without a deploy matter.
 * This repo is PUBLIC: no private links (sheets, edit URLs) in here.
 */

/** Lifetime of the set-password link in the access email (Users.auth.forgotPassword).
 * Long because there is no other way in: /forgot-password sends nothing (no email adapter). */
export const ACCESS_LINK_DAYS = 7

export type Onboarding = {
  subject: string
  lead: string
  /** "Co dalej": ordered steps with the deadline the buyer can hold us to. */
  steps: string[]
  /** Seller checklist, appended to the "Nowa sprzedaż" email. */
  sellerTodo: string[]
}

const BY_SLUG: Record<string, Onboarding> = {
  'audyt-z-omowieniem': {
    subject: 'Audyt z omówieniem: płatność przyjęta, co dalej',
    lead: 'Płatność za Audyt z omówieniem doszła. Dostałem powiadomienie o Twoim zamówieniu i od tej chwili pilnuję terminów.',
    steps: [
      'Dziś: ustaw hasło przyciskiem wyżej. Trafisz do programu, gdzie w lekcji Start jest formularz przygotowania (10 minut).',
      'Do 2 dni roboczych od formularza dostajesz ode mnie mailem kartę uruchomienia pod Twój stack.',
      'Odpalasz audyt u siebie i odsyłasz mi raport. Masz na to 30 dni od zakupu albo 7 dni od karty, zależnie od tego, co później.',
      'Do 3 dni roboczych od raportu dostajesz pisemne omówienie: które znaleziska są prawdziwe i w jakiej kolejności je naprawić.',
    ],
    sellerTodo: [
      'Wyślij klientowi mail z terminem karty.',
      'Dopisz wiersz w arkuszu „Klienci”.',
      'Dodaj miejsce w Sprincie: panel admina, Users, kupujący, Purchases, „Sprint bezpieczeństwa”. Klient już ma sprint? Zwróć 249 zł jako zwrot częściowy tej płatności (dostęp do audytu zostaje).',
      'Karta do 2 dni roboczych od formularza. Zwrot bez pytań: do 30 dni od zakupu, zanim przyjdzie raport, albo do 7 dni po omówieniu.',
    ],
  },
  'strona-bez-ai-slopu': {
    subject: 'Strona bez AI-slopu: wszystko czeka w panelu',
    lead: 'Płatność za kurs „Strona bez AI-slopu” doszła. Filmy, lekcje, prompty i materiały są już w panelu kursu.',
    steps: [
      'Dziś: ustaw hasło przyciskiem wyżej i zacznij od „Start tutaj”. Masz już stronę i coś Ci w niej nie gra? Lekcje 1 i 5. Masz notatki ze spotkania i musisz wysłać wycenę? Wszystkie 6 lekcji po kolei. W „Start tutaj” masz też zaproszenie na kanał kursu na Discordzie: tam pytasz, gdy coś nie zadziała.',
      'W panelu masz 2 krótkie filmy (około 10 minut), 6 lekcji tekstowych z promptami do skopiowania, SKILL dla agenta AI, formularz briefu, instrukcję obu narzędzi i cztery dodatki: „15 sygnałów AI-slopu”, „Katalog 14 archetypów”, „3 rozbiory przed i po” i „Wiadomość z makietą”.',
      'Gwarancja „Sprawdź na własnym zleceniu”: przez 60 dni od zakupu możesz odzyskać całą kwotę, wystarczy odpisać na tego maila. Niezależnie od tego masz 14 dni na odstąpienie od umowy. Regulamin: https://strony.devince.dev/regulamin.html, formularz odstąpienia: https://strony.devince.dev/formularz-odstapienia.html',
    ],
    sellerTodo: ['Faktura na życzenie, gdy kupujący poda NIP.'],
  },
}

export function onboardingFor(slug?: string, title?: string): Onboarding {
  const own = slug ? BY_SLUG[slug] : undefined
  if (own) return own
  return {
    subject: title ? `Masz dostęp: ${title}` : 'Twój dostęp do kursu',
    lead: title
      ? `Dostęp do „${title}” jest już na Twoim koncie.`
      : 'Dostęp jest już na Twoim koncie.',
    steps: [],
    sellerTodo: [],
  }
}
