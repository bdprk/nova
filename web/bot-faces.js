/**
 * Living Bloub-inspired organic avatars for nova.
 *
 * Designed for multi-user diversity: 20 distinct, expressive organic &
 * geometric silhouettes (squircle, pebble, cloud, ghost, jellyfish, octopus,
 * droplet, capsule, cat, bunny, bear, sprout, halo, star, and more) with
 * crisp auto-contrasting eyes, subtle specular sheen, and living animations.
 *
 * Loaded as a classic script before app.js.
 */
(function (global) {
  "use strict";

  var BOT_FACES = [
    {
      id: "nova",
      name: "超椭圆",
      color: "#3b93f0",
      body: '<path d="M50 12 C78 12 88 22 88 50 C88 78 78 88 50 88 C22 88 12 78 12 50 C12 22 22 12 50 12 Z" fill="currentColor"/>',
      decor: "",
      eyeStyle: "pill",
      eyeY: 48,
      blush: false,
    },
    {
      id: "pulse",
      name: "鹅卵石",
      color: "#8b5cf6",
      body: '<path d="M52 14 C75 13 89 28 87 52 C85 75 71 88 47 87 C24 86 11 71 13 48 C15 25 29 15 52 14 Z" fill="currentColor"/>',
      decor: "",
      eyeStyle: "round",
      eyeY: 49,
      blush: true,
    },
    {
      id: "visor",
      name: "云朵团",
      color: "#0ea5e9",
      body: '<path d="M32 78 C19 78 11 69 11 58 C11 49 17 42 25 40 C26 27 37 18 50 18 C62 18 72 26 75 38 C83 40 89 48 89 58 C89 69 80 78 68 78 Z" fill="currentColor"/>',
      decor: "",
      eyeStyle: "happy",
      eyeY: 53,
      blush: true,
    },
    {
      id: "halo",
      name: "光环团",
      color: "#3ecf8e",
      body: '<circle cx="50" cy="54" r="34" fill="currentColor"/>',
      decor: '<ellipse cx="50" cy="14" rx="18" ry="4.5" fill="none" stroke="currentColor" stroke-width="3.6" opacity="0.88" class="robot-beacon"/>',
      eyeStyle: "happy",
      eyeY: 52,
      blush: true,
    },
    {
      id: "meow",
      name: "猫咪团",
      color: "#e152b0",
      body: '<path d="M20 42 L24 14 L44 28 C48 27 52 27 56 28 L76 14 L80 42 C85 49 86 58 84 67 C81 80 68 88 50 88 C32 88 19 80 16 67 C14 58 15 49 20 42 Z" fill="currentColor"/>',
      decor: "",
      eyeStyle: "wink",
      eyeY: 55,
      blush: true,
    },
    {
      id: "pod",
      name: "胶囊团",
      color: "#f08a24",
      body: '<rect x="11" y="23" width="78" height="54" rx="27" fill="currentColor"/>',
      decor: "",
      eyeStyle: "pill",
      eyeY: 49,
      blush: false,
    },
    {
      id: "hex",
      name: "六边体",
      color: "#2fbfa0",
      body: '<path d="M50 12 L81 29 C84 31 86 34 86 38 L86 62 C86 66 84 69 81 71 L50 88 L19 71 C16 69 14 66 14 62 L14 38 C14 34 16 31 19 29 Z" fill="currentColor"/>',
      decor: "",
      eyeStyle: "bar",
      eyeY: 49,
      blush: false,
    },
    {
      id: "astro",
      name: "小幽灵",
      color: "#7c3aed",
      body: '<path d="M18 50 C18 26 32 14 50 14 C68 14 82 26 82 50 L82 78 C82 84 74 86 69 81 C65 77 61 77 57 81 C53 85 47 85 43 81 C39 77 35 77 31 81 C26 86 18 84 18 78 Z" fill="currentColor"/>',
      decor: "",
      eyeStyle: "round",
      eyeY: 46,
      blush: true,
    },
    {
      id: "spark",
      name: "水母团",
      color: "#ec4899",
      body: '<path d="M14 54 C14 28 30 14 50 14 C70 14 86 28 86 54 C86 62 80 66 75 62 C71 67 65 67 61 62 C57 68 51 68 47 62 C43 68 37 68 33 62 C29 67 23 67 19 62 C15 65 14 60 14 54 Z" fill="currentColor"/>',
      decor: '<path d="M28 69 C28 77 25 81 26 85 M43 70 C43 78 41 82 42 86 M57 70 C57 78 59 82 58 86 M72 69 C72 77 75 81 74 85" fill="none" stroke="currentColor" stroke-width="4.5" stroke-linecap="round" opacity="0.82"/>',
      eyeStyle: "round",
      eyeY: 42,
      blush: true,
    },
    {
      id: "sprout",
      name: "萌芽团",
      color: "#16a34a",
      body: '<path d="M50 22 C74 22 86 35 86 56 C86 76 72 88 50 88 C28 88 14 76 14 56 C14 35 26 22 50 22 Z" fill="currentColor"/>',
      decor: '<path d="M50 24 C50 14 40 8 33 11 C36 18 43 21 50 22 C50 14 60 8 67 11 C64 18 57 21 50 22 Z" fill="currentColor" class="robot-beacon"/>',
      eyeStyle: "happy",
      eyeY: 55,
      blush: true,
    },
    {
      id: "orbit",
      name: "水滴团",
      color: "#0284c7",
      body: '<path d="M50 10 C55 20 84 44 84 62 C84 79 69 89 50 89 C31 89 16 79 16 62 C16 44 45 20 50 10 Z" fill="currentColor"/>',
      decor: "",
      eyeStyle: "round",
      eyeY: 60,
      blush: true,
    },
    {
      id: "zen",
      name: "墨玉圆",
      color: "#0a0a0c",
      body: '<circle cx="50" cy="50" r="37" fill="currentColor"/>',
      decor: "",
      eyeStyle: "pill",
      eyeY: 49,
      blush: false,
    },
    {
      id: "bunny",
      name: "兔耳团",
      color: "#f43f5e",
      body: '<rect x="27" y="7" width="15" height="34" rx="7.5" fill="currentColor"/><rect x="58" y="7" width="15" height="34" rx="7.5" fill="currentColor"/><path d="M50 28 C73 28 85 40 85 59 C85 77 72 88 50 88 C28 88 15 77 15 59 C15 40 27 28 50 28 Z" fill="currentColor"/>',
      decor: "",
      eyeStyle: "happy",
      eyeY: 57,
      blush: true,
    },
    {
      id: "dj",
      name: "章鱼团",
      color: "#6366f1",
      body: '<path d="M50 14 C71 14 82 28 82 48 C82 57 86 64 88 71 C90 78 82 83 76 78 C73 75 71 74 68 78 C64 84 56 84 53 77 C51 74 49 74 47 77 C44 84 36 84 32 78 C29 74 27 75 24 78 C18 83 10 78 12 71 C14 64 18 57 18 48 C18 28 29 14 50 14 Z" fill="currentColor"/>',
      decor: "",
      eyeStyle: "round",
      eyeY: 45,
      blush: true,
    },
    {
      id: "crown",
      name: "星星团",
      color: "#f0b429",
      body: '<path d="M50 10 C55 10 59 24 64 28 C69 32 85 32 87 38 C89 44 76 53 74 59 C72 65 78 80 73 84 C68 88 56 79 50 79 C44 79 32 88 27 84 C22 80 28 65 26 59 C24 53 11 44 13 38 C15 32 31 32 36 28 C41 24 45 10 50 10 Z" fill="currentColor"/>',
      decor: "",
      eyeStyle: "happy",
      eyeY: 51,
      blush: true,
    },
    {
      id: "ufo",
      name: "菱形晶",
      color: "#06b6d4",
      body: '<path d="M50 11 C55 11 89 45 89 50 C89 55 55 89 50 89 C45 89 11 55 11 50 C11 45 45 11 50 11 Z" fill="currentColor"/>',
      decor: "",
      eyeStyle: "pill",
      eyeY: 50,
      blush: false,
    },
    {
      id: "devil",
      name: "三角团",
      color: "#e8483f",
      body: '<path d="M50 13 C58 13 87 65 86 74 C85 83 68 86 50 86 C32 86 15 83 14 74 C13 65 42 13 50 13 Z" fill="currentColor"/>',
      decor: "",
      eyeStyle: "wink",
      eyeY: 58,
      blush: true,
    },
    {
      id: "cyber",
      name: "五边体",
      color: "#4f46e5",
      body: '<path d="M50 12 C56 12 86 34 87 40 C89 46 77 80 71 84 C65 88 35 88 29 84 C23 80 11 46 13 40 C14 34 44 12 50 12 Z" fill="currentColor"/>',
      decor: "",
      eyeStyle: "bar",
      eyeY: 52,
      blush: false,
    },
    {
      id: "panda",
      name: "小熊团",
      color: "#8b5e3c",
      body: '<circle cx="24" cy="26" r="13" fill="currentColor"/><circle cx="76" cy="26" r="13" fill="currentColor"/><circle cx="50" cy="54" r="34" fill="currentColor"/>',
      decor: "",
      eyeStyle: "round",
      eyeY: 53,
      blush: true,
    },
    {
      id: "fox",
      name: "方方团",
      color: "#f08a24",
      body: '<rect x="14" y="14" width="72" height="72" rx="18" fill="currentColor"/>',
      decor: "",
      eyeStyle: "curious",
      eyeY: 49,
      blush: false,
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

  function isLightColor(hex) {
    var match = /^#?([0-9a-f]{6})$/i.exec(String(hex || "").trim());
    if (!match) return false;
    var n = parseInt(match[1], 16);
    var r = (n >> 16) & 255;
    var g = (n >> 8) & 255;
    var b = n & 255;
    var luma = 0.299 * r + 0.587 * g + 0.114 * b;
    return luma > 186;
  }

  // faceSvg interpolates the paint into a style attribute and the SVG is
  // assigned via innerHTML, so a color that escaped the hex whitelist could
  // break out of the attribute. The server validates bot colors on write,
  // but this sink must not depend on that staying true.
  function safePaint(value, fallback) {
    var raw = String(value == null ? "" : value).trim();
    return /^#?([0-9a-f]{3}|[0-9a-f]{6})$/i.test(raw) ? raw : fallback;
  }

  function renderEyes(face, featureColor) {
    var y = face.eyeY || 49;
    var style = face.eyeStyle || "pill";
    if (style === "round") {
      return (
        '<g class="robot-eye-l"><circle cx="39" cy="' + y + '" r="7" fill="' + featureColor + '"/></g>' +
        '<g class="robot-eye-r"><circle cx="62" cy="' + y + '" r="7" fill="' + featureColor + '"/></g>'
      );
    }
    if (style === "bar") {
      return (
        '<g class="robot-eye-l"><rect x="30" y="' + (y - 3.8) + '" width="15" height="7.6" rx="3.8" fill="' + featureColor + '"/></g>' +
        '<g class="robot-eye-r"><rect x="55" y="' + (y - 3.8) + '" width="15" height="7.6" rx="3.8" fill="' + featureColor + '"/></g>'
      );
    }
    if (style === "happy") {
      return (
        '<g class="robot-eye-l"><path d="M31 ' + (y + 2) + ' Q38.5 ' + (y - 8) + ' 46 ' + (y + 2) + '" fill="none" stroke="' + featureColor + '" stroke-width="5.2" stroke-linecap="round"/></g>' +
        '<g class="robot-eye-r"><path d="M54 ' + (y + 2) + ' Q61.5 ' + (y - 8) + ' 69 ' + (y + 2) + '" fill="none" stroke="' + featureColor + '" stroke-width="5.2" stroke-linecap="round"/></g>'
      );
    }
    if (style === "wink") {
      return (
        '<g class="robot-eye-l"><rect x="33" y="' + (y - 10) + '" width="10" height="20" rx="5" fill="' + featureColor + '"/></g>' +
        '<g class="robot-eye-r"><rect x="54" y="' + (y - 2.6) + '" width="16" height="5.2" rx="2.6" transform="rotate(8 62 ' + y + ')" fill="' + featureColor + '"/></g>'
      );
    }
    if (style === "curious") {
      return (
        '<g class="robot-eye-l"><circle cx="39" cy="' + y + '" r="7.5" fill="' + featureColor + '"/></g>' +
        '<g class="robot-eye-r"><rect x="55" y="' + (y - 9) + '" width="10" height="18" rx="5" fill="' + featureColor + '"/></g>'
      );
    }
    return (
      '<g class="robot-eye-l"><rect x="33" y="' + (y - 10.5) + '" width="10.5" height="21" rx="5.25" fill="' + featureColor + '"/></g>' +
      '<g class="robot-eye-r"><rect x="56.5" y="' + (y - 10.5) + '" width="10.5" height="21" rx="5.25" fill="' + featureColor + '"/></g>'
    );
  }

  function faceSvg(faceOrId, color) {
    var face = typeof faceOrId === "string" ? faceById(faceOrId) : (faceOrId || BOT_FACES[0]);
    var paint = safePaint(color, face.color);
    var light = isLightColor(paint);
    var featureColor = light ? "#141414" : "#ffffff";
    return (
      '<svg class="robot-svg" xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100" aria-hidden="true" style="width:100%;height:100%;display:block;color:' + paint + '">' +
      '<g class="robot-float">' +
      '<g class="robot-antenna">' + (face.decor || "") + "</g>" +
      face.body +
      '<g class="robot-eyes" transform="rotate(-6 50 50)">' + renderEyes(face, featureColor) + "</g>" +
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
    safePaint: safePaint,
  };
})(typeof window !== "undefined" ? window : globalThis);
