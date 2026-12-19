'use strict';
// Звуковые эффекты, которые плеер накладывает на голос (Web Audio API).
// Ключ — внутреннее имя, names — как зрители пишут эффект в «!голос дмитрий+эхо».
const EFFECTS = {
  none:       { title: 'без эффекта',  names: ['чисто', 'none'] },
  echo:       { title: 'эхо',          names: ['эхо', 'echo'] },
  cave:       { title: 'пещера',       names: ['пещера', 'зал', 'cave', 'reverb'] },
  radio:      { title: 'рация',        names: ['рация', 'радио', 'radio'] },
  phone:      { title: 'телефон',      names: ['телефон', 'phone'] },
  robot:      { title: 'робот',        names: ['робот', 'robot'] },
  underwater: { title: 'под водой',    names: ['вода', 'подводой', 'underwater'] },
  megaphone:  { title: 'мегафон',      names: ['мегафон', 'рупор', 'megaphone'] },
};

function findEffect(name) {
  const n = String(name || '').trim().toLowerCase();
  for (const [key, e] of Object.entries(EFFECTS)) if (key === n || e.names.includes(n)) return key;
  return null;
}

module.exports = { EFFECTS, findEffect };
