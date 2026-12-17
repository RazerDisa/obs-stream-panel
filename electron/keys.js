// Переводит сочетание из панели («Ctrl+Shift+M», «Ctrl+Num1», «Alt+Пробел»)
// в формат глобальных клавиш Electron («Control+Shift+M», «Control+num1», «Alt+Space»).
const MODS = { Ctrl: 'Control', Alt: 'Alt', Shift: 'Shift', Meta: 'Super' };
const KEYS = {
  'Пробел': 'Space', '↑': 'Up', '↓': 'Down', '←': 'Left', '→': 'Right',
  '-': '-', '=': '=', '[': '[', ']': ']', ';': ';', "'": "'", ',': ',', '.': '.', '/': '/', '\\': '\\', '`': '`',
  Enter: 'Enter', Backspace: 'Backspace', Delete: 'Delete', Insert: 'Insert', Home: 'Home', End: 'End',
  PageUp: 'PageUp', PageDown: 'PageDown', Escape: 'Escape', Tab: 'Tab', Pause: 'Pause', ScrollLock: 'Scrolllock',
  PrintScreen: 'PrintScreen',
  NumAdd: 'numadd', NumSubtract: 'numsub', NumMultiply: 'nummult', NumDivide: 'numdiv', NumDecimal: 'numdec',
  NumEnter: 'Enter',
};

export function toAccelerator(combo) {
  if (typeof combo !== 'string' || !combo) return null;
  // «+» как клавиша не встречается: панель хранит её как «=» с Shift, поэтому split безопасен.
  const parts = combo.split('+');
  const key = parts.pop();
  const mods = [];
  for (const p of parts) {
    if (!MODS[p]) return null;
    mods.push(MODS[p]);
  }
  let k = null;
  if (/^[A-Z]$/.test(key) || /^[0-9]$/.test(key)) k = key;
  else if (/^F([1-9]|1[0-9]|2[0-4])$/.test(key)) k = key;
  else if (/^Num[0-9]$/.test(key)) k = `num${key.slice(3)}`;
  else if (KEYS[key]) k = KEYS[key];
  if (!k) return null;
  return [...mods, k].join('+');
}
