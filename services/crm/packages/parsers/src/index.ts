export * from "./types.ts";
export { classify, parseZoom, isSignedConfirmation, meetingNote, isAutoReply, autoReplyHeaders } from "./classify.ts";
export { parseKontaktformular, isKontaktformular } from "./kontaktformular.ts";
export { parseCalendly, isCalendly, labeled } from "./calendly.ts";
export { parseGesendet, invoiceNumberFromFilename, slipNameFromFilename, nameKey, programFromText, recipients, INSTALLMENT } from "./gesendet.ts";
export { htmlToText, normEmail, normPhone, isOwnAddress, parseAddress, parseCalendlyDate, zurichToUtc, ownText, stripReplyPrefix } from "./text.ts";
export {
  senderGroup,
  headerFields,
  authHeaders,
  parseReceived,
  lowestCyonHop,
  isCyonHost,
  rspamdSymbols,
  accountFromSenderVia,
  accountFromAuthenticatedSender,
  cyonAuthenticated,
  verifySender,
  sentFolderAuth,
  senderTrusted,
  OWN_AUTH_DOMAINS,
  type ReceivedHop,
} from "./sender.ts";
export { isOutgoing } from "./domains.ts";
