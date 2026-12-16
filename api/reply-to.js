// RL-034: Antwortadresse für die Mail „Neuer Eintrag“. Wer beim Einreichen eine
// Adresse hinterlegt hat, bekommt die Antwort direkt. Ohne Einwilligung
// (notificationEnabled) oder bei einer Adresse mit Trennzeichen: keine.
const SINGLE_ADDRESS = /^[^\s@,;:<>"]+@[^\s@,;:<>"]+\.[^\s@,;:<>"]+$/;

function submitterReplyTo(entry) {
  if (!entry || entry.notificationEnabled !== true) return null;
  const address = typeof entry.notificationEmail === 'string' ? entry.notificationEmail.trim() : '';
  return SINGLE_ADDRESS.test(address) ? address : null;
}

module.exports = { submitterReplyTo };
