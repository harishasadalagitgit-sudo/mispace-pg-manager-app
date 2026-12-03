// All app-triggered emails go out from the PG's shared Gmail account, not
// whichever Google account happens to be logged into the browser.
export const SENDER_EMAIL = 'mispacepayingguest@gmail.com'

export function buildGmailComposeUrl(params: {
  to: string
  subject: string
  body: string
}): string {
  const query = new URLSearchParams({
    view: 'cm',
    fs: '1',
    to: params.to,
    su: params.subject,
    body: params.body,
    authuser: SENDER_EMAIL
  })
  return `https://mail.google.com/mail/?${query.toString()}`
}
