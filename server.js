/**
 * Video Cutter — локальный сервер обработки видео
 *
 * Запускается командой: node server.js
 * Открой браузер: http://localhost:3000
 *
 * Зачем нужен сервер:
 *   ffmpeg.wasm (браузерный ffmpeg) не может надёжно впекать субтитры.
 *   Настоящий ffmpeg из Homebrew (8.x) поддерживает фильтр drawtext,
 *   libx264, и работает без ограничений памяти браузера.
 *
 *   Субтитры впекаются через фильтр drawtext= (входит в стандартную сборку).
 *   Текст каждой строки пишется в отдельный UTF-8 файл (textfile=),
 *   чтобы не было проблем с экранированием кириллицы в строке команды.
 *
 * API:
 *   POST /upload             — загрузить видеофайл, вернуть fileId
 *   POST /cut                — нарезать фрагмент (SSE-стрим прогресса)
 *   POST /extract-audio      — извлечь аудио фрагмента (для Whisper)
 *   GET  /result/:fileId     — скачать готовый mp4
 *   DELETE /cleanup/:fileId  — удалить временные файлы
 */

'use strict';

const express  = require('express');
const multer   = require('multer');
const { spawn }       = require('child_process');
const { randomUUID }  = require('crypto');
const path     = require('path');
const fs       = require('fs');
const os       = require('os');

/* ═══════════════════════════════════════════════════════
   НАСТРОЙКИ
   ═══════════════════════════════════════════════════════ */

/* Путь к ffmpeg.
   Нам нужен ffmpeg-full — он включает FreeType (для фильтра drawtext=)
   и libass (для фильтра subtitles=). Обычный ffmpeg из Homebrew
   собран без этих библиотек.

   ffmpeg-full устанавливается отдельно: brew install ffmpeg-full
   Он keg-only, поэтому лежит в своей папке, а не в /opt/homebrew/bin.

   Порядок поиска:
   1. /opt/homebrew/opt/ffmpeg-full/bin/ffmpeg  (brew install ffmpeg-full)
   2. /usr/local/opt/ffmpeg-full/bin/ffmpeg      (Intel Mac)
   3. /opt/homebrew/bin/ffmpeg                   (fallback — может не иметь drawtext) */
const FFMPEG = (() => {
  const candidates = [
    '/opt/homebrew/opt/ffmpeg-full/bin/ffmpeg',
    '/usr/local/opt/ffmpeg-full/bin/ffmpeg',
    '/opt/homebrew/bin/ffmpeg',
    '/usr/local/bin/ffmpeg',
  ];
  return candidates.find(p => fs.existsSync(p)) || 'ffmpeg';
})();

/* Путь к yt-dlp для скачивания видео по URL (YouTube, TikTok, Instagram…).
   Homebrew устанавливает в /opt/homebrew/bin/yt-dlp (Apple Silicon)
   или /usr/local/bin/yt-dlp (Intel Mac).
   Установка: brew install yt-dlp */
const YTDLP = (() => {
  const candidates = [
    '/opt/homebrew/bin/yt-dlp',
    '/usr/local/bin/yt-dlp',
  ];
  return candidates.find(p => fs.existsSync(p)) || 'yt-dlp';
})();

/* Порт сервера */
const PORT = 3000;

/* Папка с TTF-шрифтами для субтитров */
const FONTS_DIR = path.join(__dirname, 'fonts');

/* Временная папка для загруженных и обработанных файлов.
   Используем системную temp-папку (без пробелов в пути) —
   это важно для ffmpeg, который получает путь в строке фильтра. */
const TEMP_DIR = path.join(os.tmpdir(), 'video-cutter');

/* Описание шрифтов, доступных в редакторе субтитров.
   drawtext использует прямой путь к TTF-файлу через fontfile=,
   поэтому именно TTF-файл определяет начертание (обычный/жирный). */
const SUBTITLE_FONTS = [
  { file: 'Roboto-Regular.ttf'    },
  { file: 'Roboto-Bold.ttf'       },
  { file: 'BebasNeue-Regular.ttf' },
];

/* ═══════════════════════════════════════════════════════
   ИНИЦИАЛИЗАЦИЯ
   ═══════════════════════════════════════════════════════ */

/* Создаём temp-папку при запуске сервера, если её ещё нет */
fs.mkdirSync(TEMP_DIR, { recursive: true });

/* Проверяем наличие ffmpeg при старте — лучше узнать сразу, чем при первом запросе */
if (!fs.existsSync(FFMPEG) && FFMPEG !== 'ffmpeg') {
  console.error(`\n⚠  ОШИБКА: ffmpeg не найден.`);
  console.error('   Для работы субтитров нужен ffmpeg-full:');
  console.error('   brew install ffmpeg-full\n');
  process.exit(1);
}

/* Предупреждаем если используется обычный ffmpeg вместо ffmpeg-full */
const isFullBuild = FFMPEG.includes('ffmpeg-full');
const isYtdlpPresent = fs.existsSync(YTDLP);
console.log(`✓ ffmpeg: ${FFMPEG}`);
console.log(isYtdlpPresent ? `✓ yt-dlp: ${YTDLP}` : `⚠  yt-dlp не найден — скачивание по URL недоступно (brew install yt-dlp)`);
if (!isFullBuild) {
  console.warn('⚠  Используется обычный ffmpeg без FreeType.');
  console.warn('   Для впекания субтитров установите: brew install ffmpeg-full');
  console.warn('   Нарезка без субтитров работает.');
}
console.log(`✓ Шрифты: ${FONTS_DIR}`);
console.log(`✓ Временная папка: ${TEMP_DIR}`);

/* ═══════════════════════════════════════════════════════
   EXPRESS И MIDDLEWARE
   ═══════════════════════════════════════════════════════ */

const app = express();

/* JSON-тело для большинства эндпоинтов */
app.use(express.json({ limit: '1mb' }));

/* Отдаём frontend (index.html) из папки проекта */
app.use(express.static(__dirname));

/* CORS — разрешаем запросы с localhost (нужно при открытии через file://).
   На практике фронтенд и сервер на одном порту, но лишним не будет. */
app.use((req, res, next) => {
  res.header('Access-Control-Allow-Origin', '*');
  res.header('Access-Control-Allow-Methods', 'GET, POST, DELETE, OPTIONS');
  res.header('Access-Control-Allow-Headers', 'Content-Type');
  if (req.method === 'OPTIONS') return res.sendStatus(200);
  next();
});

/* ═══════════════════════════════════════════════════════
   MULTER — загрузка файлов
   ═══════════════════════════════════════════════════════ */

/* Каждый загружаемый файл получает отдельную папку с UUID-именем.
   Это изолирует сессии разных файлов друг от друга. */
const storage = multer.diskStorage({
  destination: (req, file, cb) => {
    /* Генерируем уникальный ID сессии и создаём папку */
    const fileId = randomUUID();
    const jobDir = path.join(TEMP_DIR, fileId);
    fs.mkdirSync(jobDir, { recursive: true });
    /* Сохраняем fileId в объекте запроса — понадобится в обработчике */
    req.fileId = fileId;
    cb(null, jobDir);
  },
  filename: (req, file, cb) => {
    /* Сохраняем расширение оригинального файла (mp4, mov, mkv...) */
    const ext = path.extname(file.originalname).toLowerCase() || '.mp4';
    cb(null, 'input' + ext);
  },
});

const upload = multer({
  storage,
  limits: { fileSize: 4 * 1024 * 1024 * 1024 }, /* 4 ГБ максимум */
});

/* ═══════════════════════════════════════════════════════
   ВСПОМОГАТЕЛЬНЫЕ ФУНКЦИИ
   ═══════════════════════════════════════════════════════ */

/* Ищет входной файл в папке задания (называется input.mp4/input.mov/...) */
function findInputFile(jobDir) {
  if (!fs.existsSync(jobDir)) return null;
  return fs.readdirSync(jobDir).find(f => f.startsWith('input'));
}

/* Экранирует строку для использования в значении опции ffmpeg-фильтра.
   В фильтрографе ffmpeg спецсимволами в значении опции являются: \ : '
   Всё значение мы оборачиваем в одинарные кавычки, поэтому ' внутри тоже экранируем. */
function escapeFfFilterValue(s) {
  return s
    .replace(/\\/g, '\\\\') /* \ → \\ */
    .replace(/:/g,  '\\:')  /* : → \: */
    .replace(/'/g,  "\\'"); /* ' → \' */
}

/* Строит массив drawtext-фильтров для ffmpeg.
   По одному фильтру на каждую строку текста каждого субтитра.

   Почему drawtext, а не subtitles= (ASS)?
   Фильтр subtitles= требует libass, которая может отсутствовать в конкретной
   сборке ffmpeg (например, Homebrew 8.1.1 без --enable-libass).
   Фильтр drawtext= входит в стандартную сборку ffmpeg и всегда доступен.

   Почему textfile=, а не text=?
   text= требует экранирования каждого спецсимвола прямо в строке команды.
   С кириллицей и знаками препинания это ненадёжно.
   textfile= читает содержимое UTF-8 файла напрямую — никакого экранирования текста.

   Параметры:
     entries   — [{text, start, end}] — абсолютные тайминги в секундах
     style     — {fontIndex, fontSize, color, strokeColor, strokeWidth, position}
     clipStart — время начала фрагмента в оригинале (секунды)
                 нужно чтобы перевести тайминги в relative (от 0)
     jobDir    — папка задания, куда пишем временные .txt файлы */
function buildDrawtextFilters(entries, style, clipStart, jobDir) {
  const fontInfo    = SUBTITLE_FONTS[style.fontIndex] || SUBTITLE_FONTS[0];
  const fontPath    = path.join(FONTS_DIR, fontInfo.file);
  const fontSize    = style.fontSize    || 36;
  const fontColor   = (style.color        || '#ffffff').replace('#', '0x');
  const borderColor = (style.strokeColor  || '#000000').replace('#', '0x');
  const borderW     = style.strokeWidth   || 2;
  const position    = style.position      || 'bottom';

  /* Высота строки ≈ 1.35 × размер шрифта.
     Используется для правильного расположения нескольких строк. */
  const lineH = Math.round(fontSize * 1.35);

  const filters   = [];
  const textFiles = []; /* список созданных txt-файлов для логирования */

  const safeFontPath = escapeFfFilterValue(fontPath);

  for (let ei = 0; ei < entries.length; ei++) {
    const entry = entries[ei];
    if (!entry.text || !entry.text.trim()) continue;

    /* Тайминги: entry.start/end — абсолютное время в исходнике.
       После -ss startTime ffmpeg обнуляет PTS, поэтому enable=between(t,...)
       должен работать от 0 (начала вырезанного фрагмента). */
    const tStart = Math.max(0, entry.start - clipStart).toFixed(3);
    const tEnd   = Math.max(0, entry.end   - clipStart).toFixed(3);

    /* Разбиваем текст по строкам — каждая строка отдельный drawtext */
    const lines = entry.text.trim().replace(/\r\n/g, '\n').split('\n');
    const N = lines.length;

    for (let li = 0; li < N; li++) {
      const line = lines[li].trim();
      if (!line) continue;

      /* Пишем текст в отдельный UTF-8 .txt файл.
         Так текст субтитра (кириллица, знаки препинания) не попадает
         напрямую в строку ffmpeg-команды и не требует экранирования. */
      const txtFile = path.join(jobDir, `sub_${ei}_${li}.txt`);
      fs.writeFileSync(txtFile, line, 'utf8');
      textFiles.push(txtFile);

      /* Вертикальная позиция строки.
         Каждая строка смещена на lineH * номер_строки относительно блока. */
      let y;
      if (position === 'top') {
        /* Сверху: строка 0 на 20px от верха, строка 1 ниже неё и т.д. */
        y = String(20 + li * lineH);
      } else if (position === 'center') {
        /* По центру: блок из N строк вертикально по центру кадра */
        const totalH = N * lineH;
        y = `(h-${totalH})/2+${li * lineH}`;
      } else {
        /* Снизу (умолчание): строки стакуются снизу вверх.
           lineFromBottom=0 — самая нижняя строка (последняя в тексте),
           lineFromBottom=N-1 — самая верхняя (первая в тексте). */
        const lineFromBottom = N - 1 - li;
        y = `h-${lineH * (lineFromBottom + 1) + 20}`;
      }

      const safeTxtFile = escapeFfFilterValue(txtFile);

      filters.push(
        `drawtext=textfile='${safeTxtFile}'` +
        `:fontfile='${safeFontPath}'` +
        `:fontsize=${fontSize}` +
        `:fontcolor=${fontColor}` +
        `:borderw=${borderW}` +
        `:bordercolor=${borderColor}` +
        `:x=(w-tw)/2` +
        `:y=${y}` +
        `:enable='between(t,${tStart},${tEnd})'`
      );
    }
  }

  console.log(`[cut] drawtext: ${filters.length} фильтров, txt-файлов: ${textFiles.length}`);
  return { filters, textFiles };
}

/* Запускает ffmpeg и возвращает Promise<{code, stderr}>.
   Вызывает onProgress(elapsed, totalSeconds) при каждой строке stderr с time=. */
function runFfmpeg(args, totalSeconds, onProgress) {
  return new Promise((resolve) => {
    console.log('[ffmpeg] команда:', FFMPEG, args.join(' '));

    const ff = spawn(FFMPEG, args);
    let stderr = '';

    ff.stderr.on('data', chunk => {
      const text = chunk.toString();
      stderr += text;

      /* Парсим "time=HH:MM:SS.xx" из вывода ffmpeg для отображения прогресса.
         ffmpeg выводит это в stderr при перекодировании. */
      const m = text.match(/time=(\d+):(\d+):(\d+\.?\d*)/);
      if (m && onProgress && totalSeconds > 0) {
        const elapsed = +m[1] * 3600 + +m[2] * 60 + +m[3];
        onProgress(elapsed, totalSeconds);
      }
    });

    ff.on('close', code => {
      resolve({ code, stderr });
    });

    ff.on('error', err => {
      resolve({ code: -1, stderr: err.message });
    });
  });
}

/* ═══════════════════════════════════════════════════════
   ЭНДПОИНТ: POST /upload
   Принимает видеофайл через multipart/form-data.
   Возвращает { fileId, filename, size }
   ═══════════════════════════════════════════════════════ */
app.post('/upload', upload.single('video'), (req, res) => {
  if (!req.file) {
    return res.status(400).json({ error: 'Файл не получен' });
  }

  console.log(`[upload] fileId=${req.fileId} file=${req.file.filename} size=${req.file.size}`);

  res.json({
    fileId:   req.fileId,
    filename: req.file.filename,
    size:     req.file.size,
  });
});

/* ═══════════════════════════════════════════════════════
   ЭНДПОИНТ: POST /cut
   Нарезает фрагмент видео с опциональным впеканием субтитров.

   Тело запроса (JSON):
   {
     fileId:    "uuid",
     startTime: 10.5,      ← секунды
     endTime:   35.0,
     subtitles: [          ← массив строк (может быть пустым)
       { text: "Привет", start: 11.0, end: 13.5 },
       ...
     ],
     style: {
       fontIndex:   0,
       fontSize:    36,
       color:       "#ffffff",
       strokeColor: "#000000",
       strokeWidth: 2,
       position:    "bottom"
     }
   }

   Ответ: Server-Sent Events (SSE)
     event: progress  data: {"pct": 0..99}
     event: done      data: {"fileId": "uuid", "size": 123456}
     event: error     data: {"message": "...", "log": "..."}
   ═══════════════════════════════════════════════════════ */
app.post('/cut', async (req, res) => {
  const { fileId, startTime, endTime, subtitles, style } = req.body;

  /* ── Инициализация SSE-соединения ── */
  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('Connection', 'keep-alive');
  res.setHeader('X-Accel-Buffering', 'no'); /* отключаем буферизацию nginx, если он есть */
  res.flushHeaders();

  /* Вспомогательная функция отправки SSE-события */
  const send = (type, data) => {
    res.write(`event: ${type}\ndata: ${JSON.stringify(data)}\n\n`);
  };

  /* ── Проверки ── */
  const jobDir = path.join(TEMP_DIR, fileId);
  const inputFile = findInputFile(jobDir);

  if (!inputFile) {
    send('error', { message: 'Файл не найден на сервере. Загрузите видео заново.' });
    return res.end();
  }

  const inputPath  = path.join(jobDir, inputFile);
  const outputPath = path.join(jobDir, 'output.mp4');
  const duration   = endTime - startTime;

  console.log(`[cut] fileId=${fileId} start=${startTime} end=${endTime} dur=${duration.toFixed(1)}s subs=${subtitles?.length || 0}`);

  /* ── Подготовка субтитров ── */
  let vfFilter = null;

  if (subtitles && subtitles.length > 0) {
    send('progress', { pct: 0, label: 'Подготовка субтитров…' });

    /* Строим цепочку drawtext-фильтров.
       Каждая строка субтитра → отдельный drawtext= с textfile=.
       textfile= читает текст из UTF-8 файла, поэтому кириллица
       и любые спецсимволы передаются без экранирования в команде ffmpeg. */
    const { filters } = buildDrawtextFilters(subtitles, style, startTime, jobDir);

    if (filters.length > 0) {
      /* Несколько drawtext-фильтров объединяются через запятую в цепочку */
      vfFilter = filters.join(',');
      console.log(`[cut] -vf (${filters.length} drawtext): ${vfFilter}`);
    }
  }

  /* ── Аргументы ffmpeg ── */
  const args = [
    /* Быстрый поиск до входного файла — ffmpeg переходит к ближайшему ключевому
       кадру ДО startTime, потом декодирует до нужного момента.
       Это важно для sync между видео и субтитрами: filtergraph видит
       оригинальные PTS, поэтому тайминги ASS работают правильно. */
    '-ss', String(startTime),
    '-to', String(endTime),
    '-i', inputPath,

    /* Берём первую видео- и аудиодорожку явно.
       ? в -map 0:a:0? означает "если есть" — не падаем на видео без звука. */
    '-map', '0:v:0',
    '-map', '0:a:0?',
  ];

  if (vfFilter) {
    /* С субтитрами: обязательно перекодируем через libx264 */
    args.push('-vf', vfFilter);
    args.push('-c:v', 'libx264');
    args.push('-preset', 'fast');
    args.push('-crf', '20');
  } else {
    /* Без субтитров: тоже перекодируем (гарантирует I-frame в начале,
       без этого QuickTime и iPhone могут не открыть файл) */
    args.push('-c:v', 'libx264');
    args.push('-preset', 'fast');
    args.push('-crf', '20');
  }

  args.push(
    '-pix_fmt', 'yuv420p',  /* ОБЯЗАТЕЛЬНО для QuickTime/iPhone */
    '-c:a', 'aac',           /* Аудио → AAC, стандарт MP4 */
    '-movflags', '+faststart', /* moov-атом в начало файла → мгновенное воспроизведение */
    '-y',                    /* перезаписывать выходной файл без вопросов */
    outputPath,
  );

  /* ── Запуск ffmpeg ── */
  send('progress', { pct: 1, label: 'Перекодирование…' });

  let ffProcess = null;

  const result = await new Promise(resolve => {
    ffProcess = spawn(FFMPEG, args);
    let stderr = '';

    ffProcess.stderr.on('data', chunk => {
      const text = chunk.toString();
      stderr += text;

      /* Парсим time= для отображения прогресса в браузере */
      const m = text.match(/time=(\d+):(\d+):(\d+\.?\d*)/);
      if (m) {
        const elapsed = +m[1] * 3600 + +m[2] * 60 + +m[3];
        const pct     = Math.min(Math.round(elapsed / duration * 100), 99);
        send('progress', { pct, label: `Перекодирование… ${pct}%` });
      }
    });

    ffProcess.on('close', code => resolve({ code, stderr }));
    ffProcess.on('error', err  => resolve({ code: -1, stderr: err.message }));
  });

  /* Выводим полный лог ffmpeg в консоль сервера — всегда, даже при успехе */
  console.log(`[cut] ffmpeg exit=${result.code}, stderr:\n${result.stderr}`);

  /* ── Проверяем результат ── */
  if (result.code !== 0) {
    send('error', {
      message: `ffmpeg завершился с ошибкой (код ${result.code}). Проверьте лог сервера.`,
      log: result.stderr.slice(-3000), /* последние 3000 символов лога */
    });
    return res.end();
  }

  if (!fs.existsSync(outputPath) || fs.statSync(outputPath).size === 0) {
    send('error', {
      message: 'Выходной файл пустой или не создан. Попробуйте другой фрагмент.',
      log: result.stderr.slice(-3000),
    });
    return res.end();
  }

  const outSize = fs.statSync(outputPath).size;
  console.log(`[cut] output.mp4: ${outSize} байт ✓`);

  send('done', { fileId, size: outSize });
  res.end();

  /* Если клиент отключился пока ffmpeg работал — убиваем процесс */
  req.on('close', () => {
    if (ffProcess && ffProcess.exitCode === null) {
      ffProcess.kill();
      console.log('[cut] Клиент отключился, ffmpeg остановлен');
    }
  });
});

/* ═══════════════════════════════════════════════════════
   ЭНДПОИНТ: POST /extract-audio
   Извлекает аудио из выбранного фрагмента видео.
   Возвращает audio/mpeg (mp3).

   Используется для Whisper: фронтенд получает аудио от нас,
   а потом отправляет его напрямую на api.openai.com с API-ключом
   пользователя. Так ключ никогда не попадает на наш сервер.

   Тело: { fileId, startTime, endTime }
   ═══════════════════════════════════════════════════════ */
app.post('/extract-audio', async (req, res) => {
  const { fileId, startTime, endTime } = req.body;

  const jobDir    = path.join(TEMP_DIR, fileId);
  const inputFile = findInputFile(jobDir);

  if (!inputFile) {
    return res.status(404).json({ error: 'Файл не найден' });
  }

  const inputPath = path.join(jobDir, inputFile);
  const audioPath = path.join(jobDir, 'audio.mp3');

  console.log(`[whisper] Извлечение аудио: start=${startTime} end=${endTime}`);

  /* Первый проход: извлекаем аудио в 16 кГц моно, 64 кбит/с */
  const pass1 = await runFfmpeg([
    '-ss', String(startTime),
    '-to', String(endTime),
    '-i', inputPath,
    '-vn',          /* только аудио */
    '-ac', '1',     /* моно (1 канал) — Whisper хорошо работает с моно */
    '-ar', '16000', /* 16 кГц — оптимально для Whisper */
    '-b:a', '64k',  /* 64 кбит/с — хорошее качество, небольшой размер */
    '-y', audioPath,
  ], 0, null);

  if (pass1.code !== 0) {
    console.error('[whisper] Ошибка извлечения аудио:', pass1.stderr);
    return res.status(500).json({ error: 'Не удалось извлечь аудио', log: pass1.stderr });
  }

  /* Whisper API принимает файлы до 25 МБ. Если больше — пережимаем до 32 кбит/с */
  const audioSize = fs.statSync(audioPath).size;
  let finalAudioPath = audioPath;

  if (audioSize > 24.5 * 1024 * 1024) {
    console.log(`[whisper] Файл ${audioSize} байт > 24.5 МБ, пережимаем до 32 кбит/с`);
    const audio2Path = path.join(jobDir, 'audio2.mp3');

    const pass2 = await runFfmpeg([
      '-i', audioPath,
      '-b:a', '32k',
      '-y', audio2Path,
    ], 0, null);

    if (pass2.code === 0 && fs.existsSync(audio2Path)) {
      finalAudioPath = audio2Path;
      console.log(`[whisper] Пережато: ${fs.statSync(audio2Path).size} байт`);
    }
  }

  console.log(`[whisper] Отправляем аудио: ${fs.statSync(finalAudioPath).size} байт`);
  res.setHeader('Content-Type', 'audio/mpeg');
  res.sendFile(finalAudioPath);
});

/* ═══════════════════════════════════════════════════════
   ЭНДПОИНТ: GET /input/:fileId
   Отдаёт исходное видео (загруженное или скачанное по URL)
   для воспроизведения в HTML5 <video> на фронтенде.

   res.sendFile поддерживает Range-запросы — браузер может
   перематывать видео без полной загрузки (важно для больших файлов).
   ═══════════════════════════════════════════════════════ */
app.get('/input/:fileId', (req, res) => {
  const fileId = req.params.fileId;
  if (!/^[0-9a-f-]{36}$/.test(fileId)) {
    return res.status(400).send('Неверный формат fileId');
  }

  const jobDir    = path.join(TEMP_DIR, fileId);
  const inputFile = findInputFile(jobDir);

  if (!inputFile) {
    return res.status(404).send('Файл не найден');
  }

  res.sendFile(path.join(jobDir, inputFile));
});

/* ═══════════════════════════════════════════════════════
   ЭНДПОИНТ: POST /download-url
   Скачивает видео по публичной ссылке через yt-dlp.
   Поддерживает YouTube, TikTok, Instagram, ВКонтакте и тысячи
   других сайтов из списка поддерживаемых yt-dlp.

   Тело запроса: { url: "https://..." }

   Ответ: Server-Sent Events (SSE) — так же как /cut
     event: progress  data: { pct: 0..99, label: "..." }
     event: done      data: { fileId, title, size }
     event: error     data: { message: "понятная ошибка" }

   Параметры yt-dlp:
     -f bestvideo[ext=mp4]+bestaudio[ext=m4a]/...  — приоритет mp4
     --merge-output-format mp4                      — объединять в mp4
     -S res:1080                                    — ограничение 1080p
     -o input.%(ext)s                               — предсказуемое имя
     --no-playlist                                  — не скачивать плейлисты
   ═══════════════════════════════════════════════════════ */
app.post('/download-url', async (req, res) => {
  const { url } = req.body;

  /* ── SSE-заголовки ── */
  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('Connection', 'keep-alive');
  res.setHeader('X-Accel-Buffering', 'no');
  res.flushHeaders();

  const send = (type, data) => {
    res.write(`event: ${type}\ndata: ${JSON.stringify(data)}\n\n`);
  };

  /* ── Базовая проверка URL ── */
  if (!url || typeof url !== 'string' || !url.trim()) {
    send('error', { message: 'URL не указан' });
    return res.end();
  }

  let parsedUrl;
  try {
    parsedUrl = new URL(url.trim());
    if (!['http:', 'https:'].includes(parsedUrl.protocol)) {
      throw new Error('invalid protocol');
    }
  } catch (_) {
    send('error', { message: 'Некорректный URL. Проверьте ссылку и попробуйте снова.' });
    return res.end();
  }

  /* ── Проверяем наличие yt-dlp ── */
  if (!fs.existsSync(YTDLP)) {
    send('error', { message: 'yt-dlp не установлен. Выполните в Терминале: brew install yt-dlp' });
    return res.end();
  }

  /* ── Создаём папку для этого задания ── */
  const fileId = randomUUID();
  const jobDir = path.join(TEMP_DIR, fileId);
  fs.mkdirSync(jobDir, { recursive: true });

  send('progress', { pct: 0, label: 'Получение информации о видео…' });

  /* Шаблон имени выходного файла: input.mp4 (предсказуемое имя для findInputFile) */
  const outputTemplate = path.join(jobDir, 'input.%(ext)s');

  /* ── Аргументы yt-dlp ── */
  const args = [
    url.trim(),

    /* Формат: сначала пробуем mp4 видео + m4a аудио (совместимо с QuickTime).
       Fallback: лучший mp4, потом вообще лучшее что есть */
    '-f', 'bestvideo[ext=mp4]+bestaudio[ext=m4a]/best[ext=mp4]/best',

    /* Объединяем видео+аудио в mp4 (нужно если они скачались отдельно) */
    '--merge-output-format', 'mp4',

    /* Ограничиваем качество до 1080p — файлы 4K могут быть очень большими */
    '-S', 'res:1080',

    /* Предсказуемое имя файла: input.mp4 (находится через findInputFile) */
    '-o', outputTemplate,

    /* Не скачивать весь плейлист, только указанное видео */
    '--no-playlist',

    /* Не создавать промежуточные .part файлы */
    '--no-part',

    /* Таймаут TCP-подключения — 30 сек, чтобы не зависать вечно */
    '--socket-timeout', '30',

    /* Количество повторных попыток при сбое скачивания */
    '--retries', '2',

    /* Указываем yt-dlp где искать ffmpeg для слияния видео+аудио потоков.
       Без этого yt-dlp ищет ffmpeg в PATH, который может быть пустым
       при запуске через Node.js spawn. Передаём директорию с бинарником. */
    '--ffmpeg-location', path.dirname(FFMPEG),

    /* Выводим заголовок видео в stdout после скачивания.
       after_move: — специальный префикс yt-dlp: шаблон применяется
       после того как файл перемещён в конечную папку */
    '--print', 'after_move:%(title)s',

    /* Каждая строка прогресса на новой строке — удобно для парсинга */
    '--newline',

    /* Скрываем предупреждения, оставляем только ошибки */
    '--no-warnings',
  ];

  console.log('[yt-dlp] команда:', YTDLP, args.join(' '));

  /* ── Запускаем yt-dlp ── */
  let ytProcess = null;
  let titleFromStdout = '';
  let stderrLog = '';
  let stdoutLog = '';

  const result = await new Promise(resolve => {
    ytProcess = spawn(YTDLP, args);

    /* stdout: yt-dlp пишет сюда вывод --print (заголовок видео)
       и [download] прогресс при использовании --newline */
    ytProcess.stdout.on('data', chunk => {
      const text = chunk.toString();
      stdoutLog += text;

      /* Прогресс: "[download]  45.3% of   12.34MiB at  ..." */
      const progressMatch = text.match(/\[download\]\s+(\d+(?:\.\d+)?)%/);
      if (progressMatch) {
        const pct = Math.min(Math.round(parseFloat(progressMatch[1])), 99);
        send('progress', { pct, label: `Скачивание… ${pct}%` });
      }

      /* Заголовок: строки не начинающиеся с [ — вывод --print */
      for (const line of text.split('\n')) {
        const t = line.trim();
        if (t && !t.startsWith('[') && !t.startsWith('WARNING') && !t.startsWith('ERROR')) {
          titleFromStdout = t; /* берём последнюю такую строку */
        }
      }
    });

    /* stderr: ошибки, предупреждения, иногда прогресс */
    ytProcess.stderr.on('data', chunk => {
      const text = chunk.toString();
      stderrLog += text;
      console.error('[yt-dlp stderr]', text.trimEnd());

      /* Прогресс может идти и в stderr в зависимости от версии */
      const progressMatch = text.match(/\[download\]\s+(\d+(?:\.\d+)?)%/);
      if (progressMatch) {
        const pct = Math.min(Math.round(parseFloat(progressMatch[1])), 99);
        send('progress', { pct, label: `Скачивание… ${pct}%` });
      }
    });

    ytProcess.on('close', code => resolve({ code }));
    ytProcess.on('error', err  => resolve({ code: -1, spawnError: err.message }));
  });

  /* Полный лог для отладки в консоли сервера */
  if (stdoutLog) console.log('[yt-dlp stdout]\n' + stdoutLog.trimEnd());
  console.log(`[yt-dlp] exit=${result.code}`);

  /* ── Обработка ошибок ── */
  if (result.code !== 0) {
    const fullLog   = (stderrLog + stdoutLog).toLowerCase();

    /* Определяем понятное сообщение об ошибке */
    let userMessage;
    if (result.spawnError && result.spawnError.includes('ENOENT')) {
      userMessage = 'yt-dlp не найден. Установите: brew install yt-dlp';
    } else if (fullLog.includes('private video')) {
      userMessage = 'Видео приватное — для скачивания нужна авторизация.';
    } else if (fullLog.includes('sign in') || fullLog.includes('login required')) {
      userMessage = 'Требуется войти в аккаунт (видео защищено или для взрослых).';
    } else if (fullLog.includes('age-restricted') || fullLog.includes('age restricted')) {
      userMessage = 'Видео имеет возрастное ограничение — нужна авторизация.';
    } else if (fullLog.includes('video unavailable') || fullLog.includes('is unavailable')) {
      userMessage = 'Видео недоступно (возможно удалено или заблокировано в вашем регионе).';
    } else if (fullLog.includes('not a valid url') || fullLog.includes('is not a valid url')) {
      userMessage = 'Некорректный URL — сайт не поддерживается yt-dlp. Проверьте ссылку.';
    } else if (fullLog.includes('unsupported url')) {
      userMessage = 'Этот сайт не поддерживается. Попробуйте YouTube, TikTok или другой.';
    } else if (fullLog.includes('copyright') || fullLog.includes('has been removed')) {
      userMessage = 'Видео удалено или заблокировано по авторским правам.';
    } else if (fullLog.includes('404') || fullLog.includes('not found')) {
      userMessage = 'Видео не найдено (ошибка 404). Проверьте ссылку.';
    } else if (fullLog.includes('network') || fullLog.includes('connection')) {
      userMessage = 'Ошибка сети при скачивании. Проверьте интернет-соединение.';
    } else {
      userMessage = `Не удалось скачать видео (код ${result.code}). Подробности — в логе сервера.`;
    }

    /* Удаляем пустую папку задания */
    fs.rmSync(jobDir, { recursive: true, force: true });

    send('error', { message: userMessage });
    return res.end();
  }

  /* ── Ищем скачанный файл ──
     yt-dlp создаёт промежуточные файлы вида input.f399.mp4, input.f258.m4a,
     а затем мержит их в input.mp4. Ищем итоговый input.mp4 в первую очередь.
     Если мержа не было (видео уже было mp4) — берём любой input.* файл. */
  const allFiles = fs.existsSync(jobDir) ? fs.readdirSync(jobDir) : [];

  /* Пробуем взять финальный объединённый файл */
  let inputFile = allFiles.find(f => f === 'input.mp4') ||
                  allFiles.find(f => f === 'input.mkv') ||
                  allFiles.find(f => f === 'input.webm');

  /* Если финального файла нет — ищем любой input.* (возможно, слияние не нужно было) */
  if (!inputFile) {
    inputFile = allFiles.find(f => f.startsWith('input.') && !f.includes('.f') /* исключаем фрагменты */);
  }

  /* Последний вариант — любой input.* */
  if (!inputFile) {
    inputFile = allFiles.find(f => f.startsWith('input'));
  }

  if (!inputFile) {
    fs.rmSync(jobDir, { recursive: true, force: true });
    send('error', { message: 'Файл не был создан после скачивания. Попробуйте другую ссылку.' });
    return res.end();
  }

  const fileSize = fs.statSync(path.join(jobDir, inputFile)).size;
  const title    = titleFromStdout || 'Видео';

  console.log(`[yt-dlp] готово: ${inputFile} (${fileSize} байт), title="${title}"`);

  send('done', { fileId, title, size: fileSize });
  res.end();

  /* Если клиент отключился пока yt-dlp работал — останавливаем процесс */
  req.on('close', () => {
    if (ytProcess && ytProcess.exitCode === null) {
      ytProcess.kill();
      console.log('[yt-dlp] Клиент отключился, процесс остановлен');
    }
  });
});

/* ═══════════════════════════════════════════════════════
   ЭНДПОИНТ: GET /result/:fileId
   Отдаёт готовый mp4 для скачивания.
   ═══════════════════════════════════════════════════════ */
app.get('/result/:fileId', (req, res) => {
  /* Защита от path traversal: проверяем что fileId — это UUID (без слешей и точек) */
  const fileId = req.params.fileId;
  if (!/^[0-9a-f-]{36}$/.test(fileId)) {
    return res.status(400).send('Неверный формат fileId');
  }

  const outputPath = path.join(TEMP_DIR, fileId, 'output.mp4');

  if (!fs.existsSync(outputPath)) {
    return res.status(404).send('Файл не найден. Возможно, сервер был перезапущен.');
  }

  /* Content-Disposition: attachment — браузер скачивает файл, не открывает */
  res.download(outputPath, 'clip.mp4', err => {
    if (err) console.error('[result] Ошибка скачивания:', err);
  });
});

/* ═══════════════════════════════════════════════════════
   ЭНДПОИНТ: DELETE /cleanup/:fileId
   Удаляет временные файлы сессии.
   Вызывается фронтендом когда пользователь сменил файл
   или закрыл страницу.
   ═══════════════════════════════════════════════════════ */
app.delete('/cleanup/:fileId', (req, res) => {
  const fileId = req.params.fileId;
  if (!/^[0-9a-f-]{36}$/.test(fileId)) {
    return res.status(400).json({ error: 'Неверный формат fileId' });
  }

  const jobDir = path.join(TEMP_DIR, fileId);
  if (fs.existsSync(jobDir)) {
    fs.rmSync(jobDir, { recursive: true, force: true });
    console.log(`[cleanup] Удалена папка: ${jobDir}`);
  }

  res.json({ ok: true });
});

/* ═══════════════════════════════════════════════════════
   АВТООЧИСТКА СТАРЫХ ФАЙЛОВ
   Удаляем temp-папки старше 2 часов при старте сервера.
   Так они не накапливаются между сессиями.
   ═══════════════════════════════════════════════════════ */
function cleanOldTempDirs() {
  if (!fs.existsSync(TEMP_DIR)) return;

  const now     = Date.now();
  const maxAge  = 2 * 60 * 60 * 1000; /* 2 часа в миллисекундах */
  let   removed = 0;

  try {
    const entries = fs.readdirSync(TEMP_DIR);
    for (const entry of entries) {
      const fullPath = path.join(TEMP_DIR, entry);
      const stat     = fs.statSync(fullPath);
      if (stat.isDirectory() && (now - stat.mtimeMs) > maxAge) {
        fs.rmSync(fullPath, { recursive: true, force: true });
        removed++;
      }
    }
    if (removed > 0) {
      console.log(`[cleanup] Удалено старых temp-папок: ${removed}`);
    }
  } catch (err) {
    console.warn('[cleanup] Ошибка автоочистки:', err.message);
  }
}

cleanOldTempDirs();

/* ═══════════════════════════════════════════════════════
   ЗАПУСК СЕРВЕРА
   ═══════════════════════════════════════════════════════ */
app.listen(PORT, '127.0.0.1', () => {
  console.log('');
  console.log('═══════════════════════════════════════════');
  console.log(`  Video Cutter сервер запущен`);
  console.log(`  Открой в браузере: http://localhost:${PORT}`);
  console.log('═══════════════════════════════════════════');
  console.log('  Нажми Ctrl+C чтобы остановить сервер');
  console.log('');
});
