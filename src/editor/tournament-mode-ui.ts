/**
 * The command palette's "Tournament Mode" command: turns it on after one
 * confirm that says what it silences, and off straight away. (The other
 * switch is in Settings → General.)
 */

import {
  setTournamentMode,
  tournamentModeEndText,
  tournamentModeOn,
  TOURNAMENT_MODE_SILENCES,
} from './tournament-mode.js';
import { confirmDialog } from './text-prompt.js';
import { showToast } from './toast.js';

export async function toggleTournamentMode(): Promise<void> {
  if (tournamentModeOn()) {
    setTournamentMode(false);
    showToast('Tournament mode is off.');
    return;
  }
  const ok = await confirmDialog(`For one week this turns off: ${TOURNAMENT_MODE_SILENCES}`, {
    title: 'Turn on tournament mode?',
    okLabel: 'Turn on',
  });
  if (!ok) return;
  setTournamentMode(true);
  showToast(`Tournament mode is on until ${tournamentModeEndText()}.`);
}
