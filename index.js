require('dotenv').config();
const {
  Client,
  GatewayIntentBits,
  ActivityType,
  REST,
  Routes,
  SlashCommandBuilder,
  ActionRowBuilder,
  StringSelectMenuBuilder,
  EmbedBuilder,
  Events,
} = require('discord.js');
const sqlite3 = require('sqlite3').verbose();

const client = new Client({
  intents: [
    GatewayIntentBits.Guilds,
    GatewayIntentBits.GuildPresences,
  ],
});

const db = new sqlite3.Database('./database.sqlite');

const DEFAULT_DAYS = 7;
const RETENTION_DAYS = 7;
const CLEANUP_INTERVAL_MS = 60 * 60 * 1000;

// ---------- DB ----------
db.serialize(() => {
  db.run(`
    CREATE TABLE IF NOT EXISTS game_sessions (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      guild_id TEXT NOT NULL,
      user_id TEXT NOT NULL,
      game_name TEXT NOT NULL,
      game_key TEXT NOT NULL,
      started_at INTEGER NOT NULL,
      ended_at INTEGER,
      last_seen_at INTEGER NOT NULL,
      thumbnail_url TEXT,
      is_active INTEGER NOT NULL DEFAULT 1
    )
  `);

  console.log('DB 준비 완료');
});

// ---------- 유틸 ----------
function normalizeGameName(name) {
  return String(name || '')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s]/gu, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function escapeIgdbString(value) {
  return String(value || '').replace(/\\/g, '\\\\').replace(/"/g, '\\"');
}

function getPlayingActivity(presence) {
  if (!presence || !presence.activities) return null;
  return presence.activities.find(a => a.type === ActivityType.Playing) || null;
}

function formatDate(ts) {
  const d = new Date(ts);
  return `${d.getFullYear()}/${String(d.getMonth() + 1).padStart(2, '0')}/${String(d.getDate()).padStart(2, '0')} ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}

// ---------- Discord activity 썸네일 ----------
function getDiscordActivityThumbnailUrl(activity) {
  if (!activity) return null;

  const appId = activity.applicationId;
  const largeImage = activity.assets?.largeImage;

  if (!appId || !largeImage) return null;
  if (typeof largeImage !== 'string') return null;
  if (largeImage.startsWith('mp:')) return null;

  return `https://cdn.discordapp.com/app-assets/${appId}/${largeImage}.png`;
}

// ---------- IGDB 인증/검색 ----------
let igdbTokenCache = {
  accessToken: null,
  expiresAt: 0,
};

async function getIgdbAccessToken() {
  const now = Date.now();

  if (
    igdbTokenCache.accessToken &&
    igdbTokenCache.expiresAt > now + 60_000
  ) {
    return igdbTokenCache.accessToken;
  }

  const clientId = process.env.TWITCH_CLIENT_ID;
  const clientSecret = process.env.TWITCH_CLIENT_SECRET;

  if (!clientId || !clientSecret) {
    return null;
  }

  const body = new URLSearchParams({
    client_id: clientId,
    client_secret: clientSecret,
    grant_type: 'client_credentials',
  });

  const response = await fetch('https://id.twitch.tv/oauth2/token', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/x-www-form-urlencoded',
    },
    body,
  });

  if (!response.ok) {
    const text = await response.text();
    throw new Error(`IGDB 토큰 발급 실패: ${response.status} ${text}`);
  }

  const data = await response.json();

  igdbTokenCache.accessToken = data.access_token;
  igdbTokenCache.expiresAt = now + (data.expires_in * 1000);

  return igdbTokenCache.accessToken;
}

function buildIgdbImageUrl(imageId, size = 't_cover_big') {
  if (!imageId) return null;
  return `https://images.igdb.com/igdb/image/upload/${size}/${imageId}.jpg`;
}

async function searchIgdbCoverByGameName(gameName) {
  const clientId = process.env.TWITCH_CLIENT_ID;
  if (!clientId) return null;

  const accessToken = await getIgdbAccessToken();
  if (!accessToken) return null;

  const query = `
    fields name, cover.image_id;
    search "${escapeIgdbString(gameName)}";
    where cover != null;
    limit 5;
  `;

  const response = await fetch('https://api.igdb.com/v4/games', {
    method: 'POST',
    headers: {
      'Client-ID': clientId,
      'Authorization': `Bearer ${accessToken}`,
      'Accept': 'application/json',
      'Content-Type': 'text/plain',
    },
    body: query,
  });

  if (!response.ok) {
    const text = await response.text();
    throw new Error(`IGDB 게임 검색 실패: ${response.status} ${text}`);
  }

  const results = await response.json();
  if (!Array.isArray(results) || results.length === 0) {
    return null;
  }

  const normalizedTarget = normalizeGameName(gameName);

  const exact = results.find(item => normalizeGameName(item.name) === normalizedTarget);
  const picked = exact || results[0];
  const imageId = picked?.cover?.image_id;

  return buildIgdbImageUrl(imageId, 't_cover_big');
}

async function resolveThumbnailUrl(activity, gameName) {
  const discordThumb = getDiscordActivityThumbnailUrl(activity);
  if (discordThumb) {
    return discordThumb;
  }

  try {
    const igdbThumb = await searchIgdbCoverByGameName(gameName);
    return igdbThumb || null;
  } catch (error) {
    console.error(`[IGDB] 썸네일 검색 실패: ${gameName}`, error.message);
    return null;
  }
}

// ---------- DB 로직 ----------
function startSession(guildId, userId, gameName, thumbnailUrl) {
  const now = Date.now();
  const gameKey = normalizeGameName(gameName);

  db.run(
    `
    INSERT INTO game_sessions
      (guild_id, user_id, game_name, game_key, started_at, last_seen_at, thumbnail_url, is_active)
    VALUES (?, ?, ?, ?, ?, ?, ?, 1)
    `,
    [guildId, userId, gameName, gameKey, now, now, thumbnailUrl],
    err => {
      if (err) {
        console.error('세션 시작 저장 실패:', err);
        return;
      }
      console.log(`[START] user=${userId} | ${gameName} | ${formatDate(now)}`);
    }
  );
}

function endSession(guildId, userId, gameName) {
  const now = Date.now();
  const gameKey = normalizeGameName(gameName);

  db.run(
    `
    UPDATE game_sessions
    SET ended_at = ?, is_active = 0, last_seen_at = ?
    WHERE guild_id = ? AND user_id = ? AND game_key = ? AND is_active = 1
    `,
    [now, now, guildId, userId, gameKey],
    function (err) {
      if (err) {
        console.error('세션 종료 실패:', err);
        return;
      }

      if (this.changes > 0) {
        console.log(`[END] user=${userId} | ${gameName} | ${formatDate(now)}`);
      }
    }
  );
}

function updateSession(guildId, userId, gameName) {
  const now = Date.now();
  const gameKey = normalizeGameName(gameName);

  db.run(
    `
    UPDATE game_sessions
    SET last_seen_at = ?
    WHERE guild_id = ? AND user_id = ? AND game_key = ? AND is_active = 1
    `,
    [now, guildId, userId, gameKey],
    err => {
      if (err) {
        console.error('세션 갱신 실패:', err);
      }
    }
  );
}

function getRecentGames(guildId, userId, days, cb) {
  const cutoff = Date.now() - days * 24 * 60 * 60 * 1000;

  db.all(
    `
    SELECT
      game_key,
      game_name,
      MAX(started_at) AS last_started_at
    FROM game_sessions
    WHERE guild_id = ? AND user_id = ? AND started_at >= ?
    GROUP BY game_key, game_name
    ORDER BY last_started_at DESC
    LIMIT 10
    `,
    [guildId, userId, cutoff],
    cb
  );
}

function getLatestGameRecord(guildId, userId, gameKey, cb) {
  db.get(
    `
    SELECT
      game_name,
      game_key,
      started_at,
      thumbnail_url
    FROM game_sessions
    WHERE guild_id = ? AND user_id = ? AND game_key = ?
    ORDER BY started_at DESC
    LIMIT 1
    `,
    [guildId, userId, gameKey],
    cb
  );
}

function cleanupOldSessions() {
  const cutoff = Date.now() - RETENTION_DAYS * 24 * 60 * 60 * 1000;

  db.run(
    `DELETE FROM game_sessions WHERE started_at < ?`,
    [cutoff],
    function (err) {
      if (err) {
        console.error('오래된 세션 삭제 실패:', err);
        return;
      }

      if (this.changes > 0) {
        console.log(`[CLEANUP] ${this.changes}개 삭제`);
      }
    }
  );
}

// ---------- 슬래시 커맨드 ----------
async function registerCommands() {
  const commands = [
    new SlashCommandBuilder()
      .setName('gamelog')
      .setDescription('내 게임 기록 보기')
      .addIntegerOption(option =>
        option
          .setName('days')
          .setDescription('조회할 최근 일수 (기본 7일)')
          .setRequired(false)
          .setMinValue(1)
          .setMaxValue(30)
      )
      .toJSON(),
  ];

  const rest = new REST({ version: '10' }).setToken(process.env.DISCORD_TOKEN);

  await rest.put(
    Routes.applicationCommands(process.env.CLIENT_ID),
    { body: commands }
  );

  console.log('커맨드 등록 완료');
}

// ---------- Ready ----------
client.once('clientReady', async () => {
  console.log(`로그인됨: ${client.user.tag}`);
  await registerCommands();
  cleanupOldSessions();

  setInterval(() => {
    cleanupOldSessions();
  }, CLEANUP_INTERVAL_MS);

  console.log('/gamelog 사용 가능');
});

// ---------- Presence ----------
client.on('presenceUpdate', async (oldPresence, newPresence) => {
  try {
    if (!newPresence) return;

    const guildId = newPresence.guild?.id;
    const userId = newPresence.userId;

    if (!guildId || !userId) return;

    const oldGame = getPlayingActivity(oldPresence);
    const newGame = getPlayingActivity(newPresence);

    const oldName = oldGame?.name || null;
    const newName = newGame?.name || null;

    if (oldName && newName && oldName === newName) {
      updateSession(guildId, userId, newName);
      return;
    }

    if (oldName && !newName) {
      endSession(guildId, userId, oldName);
      return;
    }

    if (!oldName && newName) {
      const thumb = await resolveThumbnailUrl(newGame, newName);
      startSession(guildId, userId, newName, thumb);
      return;
    }

    if (oldName && newName && oldName !== newName) {
      endSession(guildId, userId, oldName);
      const thumb = await resolveThumbnailUrl(newGame, newName);
      startSession(guildId, userId, newName, thumb);
    }
  } catch (error) {
    console.error('presenceUpdate 처리 오류:', error);
  }
});

// ---------- Interaction ----------
client.on(Events.InteractionCreate, async interaction => {
  try {
    if (interaction.isChatInputCommand()) {
      if (interaction.commandName !== 'gamelog') return;

      const days = interaction.options.getInteger('days') || DEFAULT_DAYS;
      const guildId = interaction.guildId;
      const userId = interaction.user.id;

      getRecentGames(guildId, userId, days, async (err, rows) => {
        if (err) {
          console.error('최근 게임 목록 조회 실패:', err);
          return interaction.reply({
            content: '게임 목록을 불러오는 중 오류가 발생했어.',
            ephemeral: true,
          });
        }

        if (!rows || rows.length === 0) {
          return interaction.reply({
            content: `최근 ${days}일 동안 네 기록이 없어.`,
            ephemeral: true,
          });
        }

        const menu = new StringSelectMenuBuilder()
          .setCustomId(`gamelog_select:${userId}:${days}`)
          .setPlaceholder('게임 선택')
          .addOptions(
            rows.map((row, idx) => ({
              label: `${idx + 1}. ${row.game_name}`.slice(0, 100),
              value: row.game_key,
              description: `최근 접속 ${formatDate(row.last_started_at)}`.slice(0, 100),
            }))
          );

        await interaction.reply({
          content: `최근 ${days}일 동안의 네 게임 목록이야.`,
          components: [new ActionRowBuilder().addComponents(menu)],
          ephemeral: true,
        });
      });

      return;
    }

    if (interaction.isStringSelectMenu()) {
      if (!interaction.customId.startsWith('gamelog_select:')) return;

      const [, ownerUserId] = interaction.customId.split(':');
      const clickingUserId = interaction.user.id;

      if (ownerUserId !== clickingUserId) {
        return interaction.reply({
          content: '이 메뉴는 네가 연 것이 아니야.',
          ephemeral: true,
        });
      }

      const guildId = interaction.guildId;
      const gameKey = interaction.values[0];

      getLatestGameRecord(guildId, ownerUserId, gameKey, async (err, row) => {
        if (err) {
          console.error('선택 게임 조회 실패:', err);
          return interaction.update({
            content: '게임 기록을 불러오는 중 오류가 발생했어.',
            components: [],
          });
        }

        if (!row) {
          return interaction.update({
            content: '선택한 게임 기록을 찾지 못했어.',
            components: [],
          });
        }

        const embed = new EmbedBuilder()
          .setTitle(row.game_name)
          .setDescription(`최근 접속: ${formatDate(row.started_at)}`);

        if (row.thumbnail_url) {
          embed.setThumbnail(row.thumbnail_url);
        }

        await interaction.channel.send({
          embeds: [embed],
        });

        await interaction.update({
          content: '출력 완료',
          components: [],
        });
      });
    }
  } catch (error) {
    console.error('인터랙션 처리 오류:', error);

    if (interaction.isRepliable() && !interaction.replied && !interaction.deferred) {
      await interaction.reply({
        content: '처리 중 오류가 발생했어.',
        ephemeral: true,
      });
    }
  }
});

client.on('error', error => {
  console.error('Client error:', error);
});

client.on('warn', info => {
  console.warn('Client warn:', info);
});

client.login(process.env.DISCORD_TOKEN);