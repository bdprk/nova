/**
 * Living robot avatars for nova.
 *
 * Inspired by expressive AI companions (Grokbot / Muse): every bot is an
 * animated robot character with a glossy chassis, dark glass visor, glowing
 * eyes that blink and track the cursor, and a reactive mouth/voice bar when
 * thinking or speaking.
 *
 * Loaded as a classic script before app.js.
 */
(function (global) {
  "use strict";

  var BOT_FACES = [
    {
      id: "nova",
      name: "经典机",
      color: "#2563eb",
      antenna: '<line x1="50" y1="22" x2="50" y2="11" stroke="currentColor" stroke-width="3.5" stroke-linecap="round"/><circle cx="50" cy="9" r="4.5" fill="currentColor" class="robot-beacon"/>',
      ears: '<rect x="8" y="42" width="7" height="20" rx="3.5" fill="currentColor" opacity="0.72"/><rect x="85" y="42" width="7" height="20" rx="3.5" fill="currentColor" opacity="0.72"/>',
      head: '<rect x="16" y="22" width="68" height="60" rx="22" fill="currentColor"/>',
      visor: '<rect x="24" y="34" width="52" height="32" rx="12" fill="#0b1020"/>',
      eyeStyle: "pill",
      eyeY: 49,
    },
    {
      id: "pulse",
      name: "脉冲机",
      color: "#7c3aed",
      antenna: '<path d="M40 22 L34 11 M60 22 L66 11" stroke="currentColor" stroke-width="3" stroke-linecap="round"/><circle cx="34" cy="10" r="3.2" fill="currentColor" class="robot-beacon"/><circle cx="66" cy="10" r="3.2" fill="currentColor" class="robot-beacon"/>',
      ears: '<circle cx="13" cy="52" r="6" fill="currentColor" opacity="0.75"/><circle cx="87" cy="52" r="6" fill="currentColor" opacity="0.75"/>',
      head: '<rect x="15" y="23" width="70" height="58" rx="28" fill="currentColor"/>',
      visor: '<rect x="23" y="35" width="54" height="31" rx="15" fill="#0d0b1e"/>',
      eyeStyle: "round",
      eyeY: 49,
    },
    {
      id: "visor",
      name: "极客镜",
      color: "#0ea5e9",
      antenna: '<rect x="38" y="14" width="24" height="6" rx="3" fill="currentColor" opacity="0.85"/>',
      ears: '<rect x="9" y="38" width="6" height="26" rx="3" fill="currentColor" opacity="0.65"/><rect x="85" y="38" width="6" height="26" rx="3" fill="currentColor" opacity="0.65"/>',
      head: '<rect x="15" y="21" width="70" height="60" rx="16" fill="currentColor"/>',
      visor: '<rect x="20" y="33" width="60" height="28" rx="9" fill="#081320"/>',
      eyeStyle: "bar",
      eyeY: 47,
    },
    {
      id: "halo",
      name: "光环机",
      color: "#10b981",
      antenna: '<ellipse cx="50" cy="13" rx="20" ry="4.5" fill="none" stroke="currentColor" stroke-width="3" class="robot-beacon"/>',
      ears: '',
      head: '<rect x="18" y="24" width="64" height="58" rx="26" fill="currentColor"/>',
      visor: '<rect x="26" y="36" width="48" height="30" rx="14" fill="#071814"/>',
      eyeStyle: "happy",
      eyeY: 50,
    },
    {
      id: "meow",
      name: "猫耳机",
      color: "#f43f5e",
      antenna: '<polygon points="20,34 26,10 44,26" fill="currentColor"/><polygon points="80,34 74,10 56,26" fill="currentColor"/>',
      ears: '',
      head: '<rect x="16" y="24" width="68" height="58" rx="24" fill="currentColor"/>',
      visor: '<rect x="24" y="36" width="52" height="31" rx="13" fill="#180a12"/>',
      eyeStyle: "pill",
      eyeY: 50,
    },
    {
      id: "pod",
      name: "胶囊机",
      color: "#f59e0b",
      antenna: '<path d="M50 22 C50 14 58 10 62 12" fill="none" stroke="currentColor" stroke-width="3.2" stroke-linecap="round"/><circle cx="63" cy="12" r="3.5" fill="currentColor" class="robot-beacon"/>',
      ears: '<rect x="9" y="45" width="7" height="14" rx="3.5" fill="currentColor" opacity="0.72"/><rect x="84" y="45" width="7" height="14" rx="3.5" fill="currentColor" opacity="0.72"/>',
      head: '<ellipse cx="50" cy="53" rx="35" ry="31" fill="currentColor"/>',
      visor: '<rect x="24" y="37" width="52" height="29" rx="14.5" fill="#1a1207"/>',
      eyeStyle: "round",
      eyeY: 51,
    },
    {
      id: "hex",
      name: "机甲型",
      color: "#0f766e",
      antenna: '<line x1="50" y1="18" x2="50" y2="8" stroke="currentColor" stroke-width="3.5" stroke-linecap="round"/><polygon points="50,4 55,10 50,15 45,10" fill="currentColor" class="robot-beacon"/>',
      ears: '',
      head: '<polygon points="50,18 84,34 84,70 50,86 16,70 16,34" fill="currentColor"/>',
      visor: '<rect x="24" y="38" width="52" height="26" rx="8" fill="#071717"/>',
      eyeStyle: "bar",
      eyeY: 50,
    },
    {
      id: "astro",
      name: "宇航机",
      color: "#4f46e5",
      antenna: '<circle cx="50" cy="12" r="4" fill="currentColor" class="robot-beacon"/><line x1="50" y1="20" x2="50" y2="15" stroke="currentColor" stroke-width="3"/>',
      ears: '<rect x="8" y="40" width="8" height="22" rx="4" fill="currentColor" opacity="0.75"/><rect x="84" y="40" width="8" height="22" rx="4" fill="currentColor" opacity="0.75"/>',
      head: '<circle cx="50" cy="52" r="34" fill="currentColor"/>',
      visor: '<ellipse cx="50" cy="50" rx="25" ry="18" fill="#0b0d24"/>',
      eyeStyle: "round",
      eyeY: 49,
    },
    {
      id: "spark",
      name: "火花机",
      color: "#ec4899",
      antenna: '<path d="M48 22 L43 13 L51 13 L47 5" fill="none" stroke="currentColor" stroke-width="3" stroke-linecap="round" stroke-linejoin="round" class="robot-beacon"/>',
      ears: '<polygon points="10,48 17,40 17,62 10,56" fill="currentColor" opacity="0.75"/><polygon points="90,48 83,40 83,62 90,56" fill="currentColor" opacity="0.75"/>',
      head: '<rect x="17" y="23" width="66" height="58" rx="20" fill="currentColor"/>',
      visor: '<rect x="24" y="35" width="52" height="30" rx="11" fill="#1a0915"/>',
      eyeStyle: "pill",
      eyeY: 49,
    },
    {
      id: "sprout",
      name: "萌芽机",
      color: "#16a34a",
      antenna: '<path d="M50 24 C50 15 41 10 35 12 C39 17 44 20 50 22 C50 15 59 10 65 12 C61 17 56 20 50 22" fill="currentColor" class="robot-beacon"/>',
      ears: '',
      head: '<rect x="17" y="24" width="66" height="58" rx="26" fill="currentColor"/>',
      visor: '<rect x="25" y="36" width="50" height="30" rx="14" fill="#07190e"/>',
      eyeStyle: "happy",
      eyeY: 50,
    },
    {
      id: "orbit",
      name: "轨道机",
      color: "#0284c7",
      antenna: '<ellipse cx="50" cy="52" rx="44" ry="12" transform="rotate(-18 50 52)" fill="none" stroke="currentColor" stroke-width="2.6" opacity="0.55"/>',
      ears: '',
      head: '<circle cx="50" cy="52" r="30" fill="currentColor"/>',
      visor: '<rect x="27" y="39" width="46" height="25" rx="12.5" fill="#061523"/>',
      eyeStyle: "pill",
      eyeY: 50,
    },
    {
      id: "zen",
      name: "禅意机",
      color: "#334155",
      antenna: '<circle cx="50" cy="14" r="3.5" fill="currentColor" opacity="0.85" class="robot-beacon"/>',
      ears: '<rect x="11" y="45" width="5" height="14" rx="2.5" fill="currentColor" opacity="0.65"/><rect x="84" y="45" width="5" height="14" rx="2.5" fill="currentColor" opacity="0.65"/>',
      head: '<rect x="17" y="23" width="66" height="58" rx="24" fill="currentColor"/>',
      visor: '<rect x="25" y="36" width="50" height="29" rx="13" fill="#0b0f17"/>',
      eyeStyle: "round",
      eyeY: 49,
    },
    {
      id: "bunny",
      name: "兔耳机",
      color: "#ec4899",
      antenna: '<rect x="28" y="4" width="13" height="28" rx="6.5" fill="currentColor"/><rect x="59" y="4" width="13" height="28" rx="6.5" fill="currentColor"/><rect x="32" y="9" width="5" height="16" rx="2.5" fill="#fbcfe8" opacity="0.8"/><rect x="63" y="9" width="5" height="16" rx="2.5" fill="#fbcfe8" opacity="0.8"/>',
      ears: '',
      head: '<rect x="17" y="26" width="66" height="56" rx="26" fill="currentColor"/>',
      visor: '<rect x="25" y="38" width="50" height="29" rx="14" fill="#1f0a17"/>',
      eyeStyle: "happy",
      eyeY: 51,
    },
    {
      id: "dj",
      name: "音浪机",
      color: "#6366f1",
      antenna: '<path d="M16 50 A34 34 0 0 1 84 50" fill="none" stroke="currentColor" stroke-width="5" stroke-linecap="round"/>',
      ears: '<rect x="6" y="40" width="11" height="24" rx="5.5" fill="currentColor"/><rect x="83" y="40" width="11" height="24" rx="5.5" fill="currentColor"/>',
      head: '<rect x="19" y="26" width="62" height="56" rx="22" fill="currentColor"/>',
      visor: '<rect x="26" y="38" width="48" height="28" rx="12" fill="#0d0e26"/>',
      eyeStyle: "bar",
      eyeY: 51,
    },
    {
      id: "crown",
      name: "皇冠机",
      color: "#d97706",
      antenna: '<polygon points="28,26 32,10 43,20 50,8 57,20 68,10 72,26" fill="#fbbf24" class="robot-beacon"/>',
      ears: '<circle cx="13" cy="54" r="5" fill="currentColor" opacity="0.8"/><circle cx="87" cy="54" r="5" fill="currentColor" opacity="0.8"/>',
      head: '<rect x="17" y="24" width="66" height="58" rx="22" fill="currentColor"/>',
      visor: '<rect x="25" y="36" width="50" height="30" rx="13" fill="#1c1205"/>',
      eyeStyle: "pill",
      eyeY: 50,
    },
    {
      id: "ufo",
      name: "飞碟机",
      color: "#06b6d4",
      antenna: '<ellipse cx="50" cy="24" rx="22" ry="12" fill="#67e8f9" opacity="0.65"/><circle cx="50" cy="14" r="3.5" fill="currentColor" class="robot-beacon"/>',
      ears: '<ellipse cx="50" cy="76" rx="42" ry="9" fill="currentColor" opacity="0.55"/>',
      head: '<rect x="14" y="26" width="72" height="50" rx="25" fill="currentColor"/>',
      visor: '<rect x="22" y="36" width="56" height="28" rx="14" fill="#051821"/>',
      eyeStyle: "round",
      eyeY: 49,
    },
    {
      id: "devil",
      name: "小恶魔",
      color: "#dc2626",
      antenna: '<path d="M24 30 Q18 12 32 10 Q32 20 38 24 Z" fill="currentColor"/><path d="M76 30 Q82 12 68 10 Q68 20 62 24 Z" fill="currentColor"/>',
      ears: '',
      head: '<rect x="17" y="24" width="66" height="58" rx="22" fill="currentColor"/>',
      visor: '<rect x="25" y="36" width="50" height="30" rx="12" fill="#1c0606"/>',
      eyeStyle: "bar",
      eyeY: 50,
    },
    {
      id: "cyber",
      name: "赛博机",
      color: "#8b5cf6",
      antenna: '<line x1="34" y1="22" x2="26" y2="8" stroke="currentColor" stroke-width="3.2" stroke-linecap="round"/><line x1="66" y1="22" x2="74" y2="8" stroke="currentColor" stroke-width="3.2" stroke-linecap="round"/><circle cx="26" cy="8" r="3" fill="#22d3ee" class="robot-beacon"/><circle cx="74" cy="8" r="3" fill="#22d3ee" class="robot-beacon"/>',
      ears: '<polygon points="10,40 16,35 16,67 10,62" fill="currentColor"/><polygon points="90,40 84,35 84,67 90,62" fill="currentColor"/>',
      head: '<polygon points="24,22 76,22 86,36 82,78 68,84 32,84 18,78 14,36" fill="currentColor"/>',
      visor: '<rect x="23" y="36" width="54" height="26" rx="7" fill="#0c0720"/>',
      eyeStyle: "bar",
      eyeY: 48,
    },
    {
      id: "panda",
      name: "熊猫机",
      color: "#1e293b",
      antenna: '<circle cx="26" cy="24" r="11" fill="currentColor"/><circle cx="74" cy="24" r="11" fill="currentColor"/>',
      ears: '',
      head: '<rect x="16" y="24" width="68" height="58" rx="28" fill="#f8fafc" stroke="currentColor" stroke-width="4"/>',
      visor: '<rect x="24" y="37" width="52" height="30" rx="15" fill="#0f172a"/>',
      eyeStyle: "round",
      eyeY: 51,
    },
    {
      id: "fox",
      name: "狐狸机",
      color: "#ea580c",
      antenna: '<polygon points="18,38 22,6 46,26" fill="currentColor"/><polygon points="82,38 78,6 54,26" fill="currentColor"/><polygon points="23,28 26,13 38,24" fill="#ffedd5" opacity="0.8"/><polygon points="77,28 74,13 62,24" fill="#ffedd5" opacity="0.8"/>',
      ears: '',
      head: '<polygon points="16,32 84,32 76,78 50,86 24,78" fill="currentColor"/>',
      visor: '<rect x="24" y="40" width="52" height="27" rx="12" fill="#1c0d04"/>',
      eyeStyle: "pill",
      eyeY: 52,
    },
  ];

  var AUTO_FACE_IDS = BOT_FACES.map(function (face) { return face.id; });

  function faceById(id) {
    for (var i = 0; i < BOT_FACES.length; i += 1) {
      if (BOT_FACES[i].id === id) return BOT_FACES[i];
    }
    return BOT_FACES[0];
  }

  function isFaceId(id) {
    return BOT_FACES.some(function (face) { return face.id === id; });
  }

  function faceIdForName(name) {
    var seed = String(name || "");
    var hash = 2166136261;
    for (var i = 0; i < seed.length; i += 1) {
      hash ^= seed.charCodeAt(i);
      hash = Math.imul(hash, 16777619);
    }
    return AUTO_FACE_IDS[Math.abs(hash) % AUTO_FACE_IDS.length];
  }

  function renderEyes(face) {
    var y = face.eyeY || 49;
    var style = face.eyeStyle || "pill";
    if (style === "round") {
      return (
        '<g class="robot-eye-l"><circle cx="38" cy="' + y + '" r="5.2" fill="#e0f2fe"/><circle cx="39.6" cy="' + (y - 1.5) + '" r="1.7" fill="#ffffff"/></g>' +
        '<g class="robot-eye-r"><circle cx="62" cy="' + y + '" r="5.2" fill="#e0f2fe"/><circle cx="63.6" cy="' + (y - 1.5) + '" r="1.7" fill="#ffffff"/></g>'
      );
    }
    if (style === "bar") {
      return (
        '<g class="robot-eye-l"><rect x="31" y="' + (y - 3) + '" width="14" height="6" rx="3" fill="#7dd3fc"/></g>' +
        '<g class="robot-eye-r"><rect x="55" y="' + (y - 3) + '" width="14" height="6" rx="3" fill="#7dd3fc"/></g>'
      );
    }
    if (style === "happy") {
      return (
        '<g class="robot-eye-l"><path d="M33 ' + (y + 1.5) + ' Q38 ' + (y - 5.5) + ' 43 ' + (y + 1.5) + '" fill="none" stroke="#a7f3d0" stroke-width="3.6" stroke-linecap="round"/></g>' +
        '<g class="robot-eye-r"><path d="M57 ' + (y + 1.5) + ' Q62 ' + (y - 5.5) + ' 67 ' + (y + 1.5) + '" fill="none" stroke="#a7f3d0" stroke-width="3.6" stroke-linecap="round"/></g>'
      );
    }
    return (
      '<g class="robot-eye-l"><rect x="34" y="' + (y - 5.5) + '" width="8" height="11" rx="4" fill="#93c5fd"/><circle cx="39" cy="' + (y - 2.2) + '" r="1.6" fill="#ffffff"/></g>' +
      '<g class="robot-eye-r"><rect x="58" y="' + (y - 5.5) + '" width="8" height="11" rx="4" fill="#93c5fd"/><circle cx="63" cy="' + (y - 2.2) + '" r="1.6" fill="#ffffff"/></g>'
    );
  }

  function faceSvg(faceOrId, color) {
    var face = typeof faceOrId === "string" ? faceById(faceOrId) : (faceOrId || BOT_FACES[0]);
    var paint = color || face.color;
    return (
      '<svg class="robot-svg" xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100" aria-hidden="true" style="width:100%;height:100%;display:block;color:' + paint + '">' +
      '<g class="robot-float">' +
      '<g class="robot-antenna">' + face.antenna + "</g>" +
      face.ears +
      face.head +
      '<rect x="24" y="25" width="52" height="5" rx="2.5" fill="#ffffff" opacity="0.22"/>' +
      face.visor +
      '<g class="robot-eyes">' + renderEyes(face) + "</g>" +
      '<path class="robot-mouth" d="M44 60 Q50 64.5 56 60" fill="none" stroke="#93c5fd" stroke-width="2.4" stroke-linecap="round" opacity="0.85"/>' +
      "</g>" +
      "</svg>"
    );
  }

  global.NovaFaces = {
    FACES: BOT_FACES,
    AUTO_FACE_IDS: AUTO_FACE_IDS,
    faceById: faceById,
    isFaceId: isFaceId,
    faceIdForName: faceIdForName,
    faceSvg: faceSvg,
  };
})(typeof window !== "undefined" ? window : globalThis);
