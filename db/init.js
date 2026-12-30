const pool = require('./index');
const bcrypt = require('bcryptjs');

const initDB = async () => {
  const client = await pool.connect();
  try {
    await client.query(`
      CREATE TABLE IF NOT EXISTS users (
        id SERIAL PRIMARY KEY,
        username VARCHAR(50) UNIQUE NOT NULL,
        password_hash VARCHAR(255) NOT NULL,
        oshi_character VARCHAR(100),
        role VARCHAR(20) DEFAULT 'user',
        created_at TIMESTAMP DEFAULT NOW()
      );

      CREATE TABLE IF NOT EXISTS events (
        id SERIAL PRIMARY KEY,
        event_number INTEGER UNIQUE NOT NULL,
        name VARCHAR(200) NOT NULL,
        description TEXT,
        is_active BOOLEAN DEFAULT TRUE,
        created_at TIMESTAMP DEFAULT NOW()
      );

      CREATE TABLE IF NOT EXISTS enemies (
        id SERIAL PRIMARY KEY,
        event_id INTEGER REFERENCES events(id) ON DELETE CASCADE,
        name VARCHAR(200) NOT NULL,
        image_url TEXT,
        hp BIGINT,
        dp BIGINT,
        ep BIGINT,
        use_ep BOOLEAN DEFAULT FALSE,
        destruction_rate INTEGER,
        order_index INTEGER DEFAULT 0
      );

      CREATE TABLE IF NOT EXISTS enemy_rules (
        id SERIAL PRIMARY KEY,
        enemy_id INTEGER REFERENCES enemies(id) ON DELETE CASCADE,
        rule_text TEXT NOT NULL,
        order_index INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS scores (
        id SERIAL PRIMARY KEY,
        user_id INTEGER REFERENCES users(id) ON DELETE CASCADE,
        event_id INTEGER REFERENCES events(id) ON DELETE CASCADE,
        attribute VARCHAR(10) NOT NULL,
        approved_score BIGINT,
        pending_score BIGINT,
        approved_image_url TEXT,
        pending_image_url TEXT,
        status VARCHAR(20) DEFAULT 'pending',
        admin_note TEXT,
        created_at TIMESTAMP DEFAULT NOW(),
        updated_at TIMESTAMP DEFAULT NOW(),
        UNIQUE(user_id, event_id, attribute)
      );
    `);

    // スコア投稿のAI自動承認チェック結果
    await client.query(`
      ALTER TABLE scores ADD COLUMN IF NOT EXISTS ai_extracted_score BIGINT;
      ALTER TABLE scores ADD COLUMN IF NOT EXISTS ai_match BOOLEAN;
      ALTER TABLE scores ADD COLUMN IF NOT EXISTS ai_note TEXT;
    `);

    // usersテーブルに必須カラムが不足している場合は追加（他サービスからのリネーム復元対策）
    await client.query(`
      ALTER TABLE users ADD COLUMN IF NOT EXISTS oshi_character VARCHAR(100);
      ALTER TABLE users ADD COLUMN IF NOT EXISTS role VARCHAR(20) DEFAULT 'user';
      ALTER TABLE users ADD COLUMN IF NOT EXISTS points INTEGER DEFAULT 0;
      ALTER TABLE users ADD COLUMN IF NOT EXISTS equipped_title_id INTEGER;
      ALTER TABLE users ADD COLUMN IF NOT EXISTS last_login_date DATE;
      ALTER TABLE users ADD COLUMN IF NOT EXISTS login_streak INTEGER DEFAULT 0;
      ALTER TABLE users ADD COLUMN IF NOT EXISTS equipped_frame_id INTEGER;
      ALTER TABLE users ADD COLUMN IF NOT EXISTS total_login_days INTEGER NOT NULL DEFAULT 0;
      ALTER TABLE users ADD COLUMN IF NOT EXISTS equipped_icon_id INTEGER;
      ALTER TABLE users ADD COLUMN IF NOT EXISTS gp INTEGER NOT NULL DEFAULT 0;
      ALTER TABLE users ADD COLUMN IF NOT EXISTS gp_migrated BOOLEAN NOT NULL DEFAULT FALSE;
      ALTER TABLE users ADD COLUMN IF NOT EXISTS user_code VARCHAR(20) UNIQUE;
    `);
    await client.query(`ALTER TABLE users ALTER COLUMN user_code TYPE VARCHAR(20)`).catch(() => {});
    // comp_rank に 'Legend'（6文字）が入るよう拡張
    await client.query(`ALTER TABLE users ALTER COLUMN comp_rank TYPE VARCHAR(10)`).catch(() => {});

    // tower_usersにデータが残っている場合はusersに復元する
    await client.query(`
      DO $$ BEGIN
        IF EXISTS (
          SELECT 1 FROM information_schema.tables
          WHERE table_name = 'tower_users' AND table_schema = 'public'
        ) THEN
          INSERT INTO users (id, username, password_hash, created_at)
          SELECT id,
            CASE WHEN username IN (SELECT username FROM users)
              THEN username || '_' || id::text
              ELSE username
            END,
            password_hash, created_at
          FROM tower_users
          WHERE id NOT IN (SELECT id FROM users);
          PERFORM setval('users_id_seq', COALESCE((SELECT MAX(id) FROM users), 1));
        END IF;
      END $$;
    `);

    // tower_usersを参照しているFK制約をusersに向け直す（tower専用テーブルは除外）
    await client.query(`
      DO $$ DECLARE
        r RECORD;
      BEGIN
        FOR r IN (
          SELECT tc.table_name, kcu.column_name, tc.constraint_name, rc.delete_rule
          FROM information_schema.table_constraints tc
          JOIN information_schema.key_column_usage kcu
            ON tc.constraint_name = kcu.constraint_name AND tc.table_schema = kcu.table_schema
          JOIN information_schema.referential_constraints rc
            ON tc.constraint_name = rc.constraint_name
          JOIN information_schema.table_constraints tc2
            ON rc.unique_constraint_name = tc2.constraint_name
          WHERE tc2.table_name = 'tower_users'
            AND tc.constraint_type = 'FOREIGN KEY'
            AND tc.table_schema = 'public'
            AND tc.table_name NOT IN ('saves', 'gacha_history', 'transactions')
        )
        LOOP
          EXECUTE format('ALTER TABLE %I DROP CONSTRAINT IF EXISTS %I', r.table_name, r.constraint_name);
          IF r.delete_rule = 'CASCADE' THEN
            EXECUTE format('ALTER TABLE %I ADD CONSTRAINT %I FOREIGN KEY (%I) REFERENCES users(id) ON DELETE CASCADE', r.table_name, r.constraint_name, r.column_name);
          ELSIF r.delete_rule = 'SET NULL' THEN
            EXECUTE format('ALTER TABLE %I ADD CONSTRAINT %I FOREIGN KEY (%I) REFERENCES users(id) ON DELETE SET NULL', r.table_name, r.constraint_name, r.column_name);
          ELSE
            EXECUTE format('ALTER TABLE %I ADD CONSTRAINT %I FOREIGN KEY (%I) REFERENCES users(id)', r.table_name, r.constraint_name, r.column_name);
          END IF;
        END LOOP;
      END $$;
    `);

    // 管理者アカウントの自動作成
    if (process.env.ADMIN_USERNAME && process.env.ADMIN_PASSWORD) {
      const existing = await client.query(
        'SELECT id FROM users WHERE username = $1',
        [process.env.ADMIN_USERNAME]
      );
      if (existing.rows.length === 0) {
        const hash = await bcrypt.hash(process.env.ADMIN_PASSWORD, 10);
        await client.query(
          "INSERT INTO users (username, password_hash, role) VALUES ($1, $2, 'admin')",
          [process.env.ADMIN_USERNAME, hash]
        );
        console.log(`管理者アカウントを作成しました: ${process.env.ADMIN_USERNAME}`);
      }
    }

    // カラム追加・テーブル追加（既存DBへのマイグレーション）
    await client.query(`
      ALTER TABLE enemies ADD COLUMN IF NOT EXISTS weak_attributes TEXT;
      ALTER TABLE events ADD COLUMN IF NOT EXISTS submission_start TIMESTAMPTZ;
      ALTER TABLE events ADD COLUMN IF NOT EXISTS submission_end TIMESTAMPTZ;
      ALTER TABLE events ADD COLUMN IF NOT EXISTS points_distributed BOOLEAN DEFAULT FALSE;
      ALTER TABLE users ADD COLUMN IF NOT EXISTS points INTEGER DEFAULT 0;
      ALTER TABLE users ADD COLUMN IF NOT EXISTS equipped_title_id INTEGER;
      ALTER TABLE users ADD COLUMN IF NOT EXISTS last_login_date DATE;
      ALTER TABLE users ADD COLUMN IF NOT EXISTS login_streak INTEGER DEFAULT 0;
      ALTER TABLE users ADD COLUMN IF NOT EXISTS equipped_frame_id INTEGER;
      ALTER TABLE users ADD COLUMN IF NOT EXISTS total_login_days INTEGER NOT NULL DEFAULT 0;

      CREATE TABLE IF NOT EXISTS frames (
        id SERIAL PRIMARY KEY,
        name VARCHAR(100) NOT NULL,
        description TEXT,
        point_cost INTEGER NOT NULL,
        css_class VARCHAR(50) NOT NULL,
        is_active BOOLEAN DEFAULT TRUE,
        created_at TIMESTAMP DEFAULT NOW()
      );

      CREATE TABLE IF NOT EXISTS user_frames (
        id SERIAL PRIMARY KEY,
        user_id INTEGER REFERENCES users(id) ON DELETE CASCADE,
        frame_id INTEGER REFERENCES frames(id) ON DELETE CASCADE,
        acquired_at TIMESTAMP DEFAULT NOW(),
        UNIQUE(user_id, frame_id)
      );

      CREATE TABLE IF NOT EXISTS event_rules (
        id SERIAL PRIMARY KEY,
        event_id INTEGER REFERENCES events(id) ON DELETE CASCADE,
        rule_text TEXT NOT NULL,
        order_index INTEGER NOT NULL DEFAULT 0
      );

      CREATE TABLE IF NOT EXISTS settings (
        key VARCHAR(100) PRIMARY KEY,
        value TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS titles (
        id SERIAL PRIMARY KEY,
        name VARCHAR(100) NOT NULL,
        description TEXT,
        point_cost INTEGER,
        is_active BOOLEAN DEFAULT TRUE,
        created_at TIMESTAMP DEFAULT NOW()
      );

      CREATE TABLE IF NOT EXISTS user_titles (
        id SERIAL PRIMARY KEY,
        user_id INTEGER REFERENCES users(id) ON DELETE CASCADE,
        title_id INTEGER REFERENCES titles(id) ON DELETE CASCADE,
        acquired_at TIMESTAMP DEFAULT NOW(),
        UNIQUE(user_id, title_id)
      );

      CREATE TABLE IF NOT EXISTS point_history (
        id SERIAL PRIMARY KEY,
        user_id INTEGER REFERENCES users(id) ON DELETE CASCADE,
        amount INTEGER NOT NULL,
        reason TEXT,
        created_at TIMESTAMP DEFAULT NOW()
      );

      ALTER TABLE users ADD COLUMN IF NOT EXISTS equipped_icon_id INTEGER;
      ALTER TABLE users ADD COLUMN IF NOT EXISTS gp INTEGER NOT NULL DEFAULT 0;
      ALTER TABLE users ADD COLUMN IF NOT EXISTS gp_migrated BOOLEAN NOT NULL DEFAULT FALSE;

      CREATE TABLE IF NOT EXISTS gp_history (
        id SERIAL PRIMARY KEY,
        user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        amount INTEGER NOT NULL,
        reason TEXT,
        created_at TIMESTAMPTZ DEFAULT NOW()
      );

      CREATE TABLE IF NOT EXISTS gacha_icons (
        id SERIAL PRIMARY KEY,
        name VARCHAR(100) NOT NULL,
        rarity VARCHAR(5) NOT NULL,
        image_url TEXT NOT NULL,
        is_active BOOLEAN DEFAULT TRUE,
        created_at TIMESTAMP DEFAULT NOW()
      );
      ALTER TABLE gacha_icons ADD COLUMN IF NOT EXISTS unit VARCHAR(10);

      CREATE TABLE IF NOT EXISTS user_icons (
        id SERIAL PRIMARY KEY,
        user_id INTEGER REFERENCES users(id) ON DELETE CASCADE,
        icon_id INTEGER REFERENCES gacha_icons(id) ON DELETE CASCADE,
        acquired_at TIMESTAMP DEFAULT NOW(),
        UNIQUE(user_id, icon_id)
      );

      CREATE TABLE IF NOT EXISTS special_login_bonuses (
        id SERIAL PRIMARY KEY,
        title VARCHAR(100) NOT NULL,
        start_date DATE NOT NULL,
        end_date DATE NOT NULL,
        max_claims INTEGER NOT NULL DEFAULT 1,
        points_per_claim INTEGER NOT NULL DEFAULT 1,
        is_active BOOLEAN DEFAULT TRUE,
        created_at TIMESTAMP DEFAULT NOW()
      );

      CREATE TABLE IF NOT EXISTS special_login_bonus_claims (
        id SERIAL PRIMARY KEY,
        user_id INTEGER REFERENCES users(id) ON DELETE CASCADE,
        bonus_id INTEGER REFERENCES special_login_bonuses(id) ON DELETE CASCADE,
        claimed_count INTEGER DEFAULT 0,
        last_claimed_date DATE,
        UNIQUE(user_id, bonus_id)
      );

      CREATE TABLE IF NOT EXISTS gacha_pools (
        id SERIAL PRIMARY KEY,
        name VARCHAR(100) NOT NULL,
        description TEXT,
        image_url TEXT,
        is_active BOOLEAN DEFAULT TRUE,
        order_index INTEGER DEFAULT 0,
        created_at TIMESTAMP DEFAULT NOW()
      );

      ALTER TABLE gacha_pools ADD COLUMN IF NOT EXISTS image_url TEXT;
      ALTER TABLE gacha_pools ADD COLUMN IF NOT EXISTS start_at TIMESTAMPTZ;
      ALTER TABLE gacha_pools ADD COLUMN IF NOT EXISTS end_at TIMESTAMPTZ;
      ALTER TABLE events ADD COLUMN IF NOT EXISTS points_distributed_at TIMESTAMPTZ;
      ALTER TABLE gacha_pools ADD COLUMN IF NOT EXISTS side VARCHAR(5) NOT NULL DEFAULT '表';
      -- ガチャごとの確率・コスト（空なら標準のガチャ設定と同じ）
      ALTER TABLE gacha_pools ADD COLUMN IF NOT EXISTS ss_rate NUMERIC(6,3);
      ALTER TABLE gacha_pools ADD COLUMN IF NOT EXISTS s_rate NUMERIC(6,3);
      ALTER TABLE gacha_pools ADD COLUMN IF NOT EXISTS single_cost INTEGER;
      ALTER TABLE gacha_pools ADD COLUMN IF NOT EXISTS multi_cost INTEGER;
      -- 10連の最後の1枚：空・'S' なら S以上確定、'SS' なら SS確定
      ALTER TABLE gacha_pools ADD COLUMN IF NOT EXISTS last_guarantee VARCHAR(3);
      -- 10連の最後の1枚を、引く人がまだ持っていないアイコンから出す（確定のレア度の中に未所持がなければ通常どおり）
      ALTER TABLE gacha_pools ADD COLUMN IF NOT EXISTS last_unowned BOOLEAN NOT NULL DEFAULT FALSE;
      -- 引ける種類（空なら両方、'single' 単発のみ、'multi' 10連のみ）と、1人が引ける回数（空なら無制限。10連も1回と数える）
      ALTER TABLE gacha_pools ADD COLUMN IF NOT EXISTS pull_types VARCHAR(10);
      ALTER TABLE gacha_pools ADD COLUMN IF NOT EXISTS pull_limit INTEGER;
      -- 解放条件（空なら誰でも引ける）。{ events:[イベントID], mode:'all'|'any', attrs:[属性]（空なら問わない）, min_attrs:1以上, count:'per'|'total', hide:満たしていない人に出さないなら true, admin_pull:管理者は満たしていなくても引けるなら true }
      ALTER TABLE gacha_pools ADD COLUMN IF NOT EXISTS entry_cond JSONB;
      -- true ならこのガチャではGP交換をしない
      ALTER TABLE gacha_pools ADD COLUMN IF NOT EXISTS no_gp_exchange BOOLEAN NOT NULL DEFAULT FALSE;
      -- 復刻：元のガチャ（設定をコピーした別のガチャとして開くので、引いた記録・回数制限は別々になる。復刻の復刻も元は最初のガチャ）
      ALTER TABLE gacha_pools ADD COLUMN IF NOT EXISTS rerun_of INTEGER REFERENCES gacha_pools(id) ON DELETE SET NULL;
      -- 'sp' なら SPガチャ（SP で引く・単発のみ・SS/SSR の未所持から1枚・GPなし。routes/gacha.js）。作るときに決めて、あとから変えない
      ALTER TABLE gacha_pools ADD COLUMN IF NOT EXISTS currency VARCHAR(4);
      ALTER TABLE scores ADD COLUMN IF NOT EXISTS is_anonymous BOOLEAN DEFAULT FALSE;

      ALTER TABLE users ADD COLUMN IF NOT EXISTS is_internal BOOLEAN NOT NULL DEFAULT FALSE;
      ALTER TABLE users ADD COLUMN IF NOT EXISTS equipped_internal_title_id INTEGER;
      ALTER TABLE scores ADD COLUMN IF NOT EXISTS ranking_scope VARCHAR(10) NOT NULL DEFAULT 'internal';
      ALTER TABLE titles ADD COLUMN IF NOT EXISTS scope VARCHAR(10) NOT NULL DEFAULT 'common';
      ALTER TABLE enemies ADD COLUMN IF NOT EXISTS external_image_url TEXT;
      ALTER TABLE events ADD COLUMN IF NOT EXISTS points_distributed_external BOOLEAN DEFAULT FALSE;
      ALTER TABLE events ADD COLUMN IF NOT EXISTS points_distributed_external_at TIMESTAMPTZ;
      ALTER TABLE users ADD COLUMN IF NOT EXISTS google_id TEXT UNIQUE;
      ALTER TABLE users ADD COLUMN IF NOT EXISTS comp_rank VARCHAR(10) DEFAULT 'C';
      ALTER TABLE users ADD COLUMN IF NOT EXISTS rank_points INTEGER DEFAULT 0;
      ALTER TABLE users ADD COLUMN IF NOT EXISTS s_rate FLOAT DEFAULT NULL;
      ALTER TABLE users ADD COLUMN IF NOT EXISTS x_rate FLOAT DEFAULT NULL;
      ALTER TABLE events ADD COLUMN IF NOT EXISTS event_type VARCHAR(20) DEFAULT 'score_attack';
      ALTER TABLE users ADD COLUMN IF NOT EXISTS twitter_username VARCHAR(15) DEFAULT NULL;
      ALTER TABLE scores ADD COLUMN IF NOT EXISTS youtube_url VARCHAR(255) DEFAULT NULL;
      ALTER TABLE scores ADD COLUMN IF NOT EXISTS youtube_score INTEGER DEFAULT NULL;
      ALTER TABLE users ADD COLUMN IF NOT EXISTS youtube_channel VARCHAR(200) DEFAULT NULL;
    `);

    // destruction_rate を VARCHAR→INTEGER に変換（既存DBのマイグレーション）
    await client.query(`
      DO $$ BEGIN
        IF EXISTS (
          SELECT 1 FROM information_schema.columns
          WHERE table_name = 'enemies'
            AND column_name = 'destruction_rate'
            AND data_type = 'character varying'
        ) THEN
          UPDATE enemies
            SET destruction_rate = regexp_replace(destruction_rate, '[^0-9]', '', 'g')
            WHERE destruction_rate IS NOT NULL;
          ALTER TABLE enemies
            ALTER COLUMN destruction_rate TYPE INTEGER
            USING destruction_rate::integer;
        END IF;
      END $$;
    `);

    await client.query(`

      CREATE TABLE IF NOT EXISTS gacha_pool_icons (
        pool_id INTEGER REFERENCES gacha_pools(id) ON DELETE CASCADE,
        icon_id INTEGER REFERENCES gacha_icons(id) ON DELETE CASCADE,
        PRIMARY KEY (pool_id, icon_id)
      );

      CREATE TABLE IF NOT EXISTS gacha_pool_pickups (
        pool_id INTEGER REFERENCES gacha_pools(id) ON DELETE CASCADE,
        icon_id INTEGER REFERENCES gacha_icons(id) ON DELETE CASCADE,
        PRIMARY KEY (pool_id, icon_id)
      );

      CREATE TABLE IF NOT EXISTS gacha_pull_logs (
        id SERIAL PRIMARY KEY,
        user_id INTEGER REFERENCES users(id) ON DELETE CASCADE,
        pool_id INTEGER REFERENCES gacha_pools(id) ON DELETE SET NULL,
        pull_type VARCHAR(10) NOT NULL,
        pulled_at TIMESTAMPTZ DEFAULT NOW()
      );

      CREATE TABLE IF NOT EXISTS feedback (
        id SERIAL PRIMARY KEY,
        user_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
        category VARCHAR(20) NOT NULL DEFAULT 'その他',
        body TEXT NOT NULL,
        is_read BOOLEAN NOT NULL DEFAULT FALSE,
        created_at TIMESTAMPTZ DEFAULT NOW()
      );

      ALTER TABLE feedback ADD COLUMN IF NOT EXISTS reply TEXT;
      ALTER TABLE feedback ADD COLUMN IF NOT EXISTS replied_at TIMESTAMPTZ;
      ALTER TABLE feedback ADD COLUMN IF NOT EXISTS reply_read BOOLEAN NOT NULL DEFAULT FALSE;

      CREATE TABLE IF NOT EXISTS feedback_messages (
        id SERIAL PRIMARY KEY,
        feedback_id INTEGER REFERENCES feedback(id) ON DELETE CASCADE,
        user_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
        body TEXT NOT NULL,
        created_at TIMESTAMPTZ DEFAULT NOW()
      );

      CREATE TABLE IF NOT EXISTS event_interim_distributions (
        id SERIAL PRIMARY KEY,
        event_id INTEGER REFERENCES events(id) ON DELETE CASCADE,
        distributed_count INTEGER NOT NULL DEFAULT 0,
        distributed_at TIMESTAMPTZ DEFAULT NOW()
      );
      ALTER TABLE event_interim_distributions ADD COLUMN IF NOT EXISTS type VARCHAR(10) DEFAULT 'internal';
    `);

    // 通知・ガチャ設定の初期値
    await client.query(`
      INSERT INTO settings (key, value) VALUES ('notify_on_submit', 'false') ON CONFLICT (key) DO NOTHING;
      INSERT INTO settings (key, value) VALUES ('ai_score_check_enabled', 'true') ON CONFLICT (key) DO NOTHING;
      INSERT INTO settings (key, value) VALUES ('gacha_ss_rate', '3') ON CONFLICT (key) DO NOTHING;
      INSERT INTO settings (key, value) VALUES ('gacha_s_rate', '15') ON CONFLICT (key) DO NOTHING;
      INSERT INTO settings (key, value) VALUES ('gacha_a_rate', '82') ON CONFLICT (key) DO NOTHING;
      INSERT INTO settings (key, value) VALUES ('gacha_single_cost', '50') ON CONFLICT (key) DO NOTHING;
      INSERT INTO settings (key, value) VALUES ('gacha_multi_cost', '450') ON CONFLICT (key) DO NOTHING;
      INSERT INTO settings (key, value) VALUES ('gacha_show_nav', 'false') ON CONFLICT (key) DO NOTHING;
      INSERT INTO settings (key, value) VALUES ('gacha_dup_ss_pts', '30') ON CONFLICT (key) DO NOTHING;
      INSERT INTO settings (key, value) VALUES ('gacha_dup_s_pts', '10') ON CONFLICT (key) DO NOTHING;
      INSERT INTO settings (key, value) VALUES ('gacha_dup_a_pts', '3') ON CONFLICT (key) DO NOTHING;
      INSERT INTO settings (key, value) VALUES ('rank_pts_1', '100') ON CONFLICT (key) DO NOTHING;
      INSERT INTO settings (key, value) VALUES ('rank_pts_2', '95') ON CONFLICT (key) DO NOTHING;
      INSERT INTO settings (key, value) VALUES ('rank_pts_3', '95') ON CONFLICT (key) DO NOTHING;
      INSERT INTO settings (key, value) VALUES ('rank_pts_4', '90') ON CONFLICT (key) DO NOTHING;
      INSERT INTO settings (key, value) VALUES ('rank_pts_5', '90') ON CONFLICT (key) DO NOTHING;
      INSERT INTO settings (key, value) VALUES ('rank_pts_6', '80') ON CONFLICT (key) DO NOTHING;
      INSERT INTO settings (key, value) VALUES ('rank_pts_7', '80') ON CONFLICT (key) DO NOTHING;
      INSERT INTO settings (key, value) VALUES ('rank_pts_8', '80') ON CONFLICT (key) DO NOTHING;
      INSERT INTO settings (key, value) VALUES ('rank_pts_9', '80') ON CONFLICT (key) DO NOTHING;
      INSERT INTO settings (key, value) VALUES ('rank_pts_10', '80') ON CONFLICT (key) DO NOTHING;
      INSERT INTO settings (key, value) VALUES ('rank_pts_11_15', '60') ON CONFLICT (key) DO NOTHING;
      INSERT INTO settings (key, value) VALUES ('rank_pts_16_20', '50') ON CONFLICT (key) DO NOTHING;
      INSERT INTO settings (key, value) VALUES ('rank_pts_21plus', '30') ON CONFLICT (key) DO NOTHING;
      INSERT INTO settings (key, value) VALUES ('login_bonus_day1', '1') ON CONFLICT (key) DO NOTHING;
      INSERT INTO settings (key, value) VALUES ('login_bonus_day2', '1') ON CONFLICT (key) DO NOTHING;
      INSERT INTO settings (key, value) VALUES ('login_bonus_day3', '1') ON CONFLICT (key) DO NOTHING;
      INSERT INTO settings (key, value) VALUES ('login_bonus_day4', '1') ON CONFLICT (key) DO NOTHING;
      INSERT INTO settings (key, value) VALUES ('login_bonus_day5', '1') ON CONFLICT (key) DO NOTHING;
      INSERT INTO settings (key, value) VALUES ('login_bonus_day6', '1') ON CONFLICT (key) DO NOTHING;
      INSERT INTO settings (key, value) VALUES ('login_bonus_day7', '4') ON CONFLICT (key) DO NOTHING;
      INSERT INTO settings (key, value) VALUES ('login_bonus_score_m2', '10') ON CONFLICT (key) DO NOTHING;
      INSERT INTO settings (key, value) VALUES ('login_bonus_score_m1', '15') ON CONFLICT (key) DO NOTHING;
      INSERT INTO settings (key, value) VALUES ('login_bonus_score_0',  '25') ON CONFLICT (key) DO NOTHING;
      INSERT INTO settings (key, value) VALUES ('login_bonus_score_p1', '40') ON CONFLICT (key) DO NOTHING;
      INSERT INTO settings (key, value) VALUES ('login_bonus_score_p2', '100') ON CONFLICT (key) DO NOTHING;
      INSERT INTO settings (key, value) VALUES ('ext_rank_pts_1_5',    '100') ON CONFLICT (key) DO NOTHING;
      INSERT INTO settings (key, value) VALUES ('ext_rank_pts_6_10',   '80')  ON CONFLICT (key) DO NOTHING;
      INSERT INTO settings (key, value) VALUES ('ext_rank_pts_11_20',  '60')  ON CONFLICT (key) DO NOTHING;
      INSERT INTO settings (key, value) VALUES ('ext_rank_pts_21_30',  '40')  ON CONFLICT (key) DO NOTHING;
      INSERT INTO settings (key, value) VALUES ('ext_rank_pts_31_50',  '20')  ON CONFLICT (key) DO NOTHING;
      INSERT INTO settings (key, value) VALUES ('ext_rank_pts_51_100', '10')  ON CONFLICT (key) DO NOTHING;
      INSERT INTO settings (key, value) VALUES ('ext_rank_pts_101plus','5')   ON CONFLICT (key) DO NOTHING;
    `);

    // Renderプラン移行で生成された重複制約 users_pkey1 を安全に削除（依存FK全件を動的処理）
    {
      const pkey1Check = await client.query(
        `SELECT 1 FROM information_schema.table_constraints
         WHERE table_name='users' AND constraint_name='users_pkey1'`
      );
      if (pkey1Check.rows.length > 0) {
        console.log('[migration] users_pkey1 を検出、削除処理を開始');

        // 依存FK を全件取得
        const fkRows = await client.query(`
          SELECT tc.table_name, tc.constraint_name, kcu.column_name, rc.delete_rule
          FROM information_schema.table_constraints tc
          JOIN information_schema.key_column_usage kcu
            ON tc.constraint_name = kcu.constraint_name AND tc.table_schema = kcu.table_schema
          JOIN information_schema.referential_constraints rc
            ON tc.constraint_name = rc.constraint_name
          JOIN information_schema.table_constraints tc2
            ON rc.unique_constraint_name = tc2.constraint_name
          WHERE tc2.constraint_name = 'users_pkey1'
            AND tc.constraint_type = 'FOREIGN KEY'
            AND tc.table_schema = 'public'
        `);
        console.log('[migration] 依存FK数:', fkRows.rows.length);

        // 依存FK を削除
        for (const fk of fkRows.rows) {
          await client.query(`ALTER TABLE "${fk.table_name}" DROP CONSTRAINT IF EXISTS "${fk.constraint_name}"`);
          console.log('[migration] FK削除:', fk.table_name, fk.constraint_name);
        }

        // 重複制約を削除
        await client.query('ALTER TABLE users DROP CONSTRAINT users_pkey1');
        console.log('[migration] users_pkey1 削除完了');

        // PRIMARY KEY がなければ追加
        const pkCheck = await client.query(
          `SELECT 1 FROM pg_constraint WHERE conrelid='users'::regclass AND contype='p'`
        );
        if (pkCheck.rows.length === 0) {
          await client.query('ALTER TABLE users ADD PRIMARY KEY (id)');
          console.log('[migration] PRIMARY KEY を再追加');
        }

        // FK を正規主キー参照で再追加
        for (const fk of fkRows.rows) {
          const onDelete = fk.delete_rule === 'CASCADE' ? 'ON DELETE CASCADE'
                         : fk.delete_rule === 'SET NULL' ? 'ON DELETE SET NULL' : '';
          await client.query(
            `ALTER TABLE "${fk.table_name}" ADD CONSTRAINT "${fk.constraint_name}"
             FOREIGN KEY ("${fk.column_name}") REFERENCES users(id) ${onDelete}`
          );
          console.log('[migration] FK再追加:', fk.table_name, fk.constraint_name);
        }
        console.log('[migration] users_pkey1 削除処理完了');
      }
    }

    // 全テーブルのシーケンスずれを修正（DB復元後などでシーケンスがリセットされる対策）
    await client.query(`
      SELECT setval('users_id_seq',                    COALESCE((SELECT MAX(id) FROM users), 1));
      SELECT setval('events_id_seq',                   COALESCE((SELECT MAX(id) FROM events), 1));
      SELECT setval('enemies_id_seq',                  COALESCE((SELECT MAX(id) FROM enemies), 1));
      SELECT setval('scores_id_seq',                   COALESCE((SELECT MAX(id) FROM scores), 1));
      SELECT setval('point_history_id_seq',            COALESCE((SELECT MAX(id) FROM point_history), 1));
      SELECT setval('titles_id_seq',                   COALESCE((SELECT MAX(id) FROM titles), 1));
      SELECT setval('frames_id_seq',                   COALESCE((SELECT MAX(id) FROM frames), 1));
      SELECT setval('gacha_icons_id_seq',              COALESCE((SELECT MAX(id) FROM gacha_icons), 1));
      SELECT setval('gacha_pools_id_seq',              COALESCE((SELECT MAX(id) FROM gacha_pools), 1));
      SELECT setval('gacha_pull_logs_id_seq',          COALESCE((SELECT MAX(id) FROM gacha_pull_logs), 1));
      SELECT setval('feedback_id_seq',                 COALESCE((SELECT MAX(id) FROM feedback), 1));
      SELECT setval('feedback_messages_id_seq',        COALESCE((SELECT MAX(id) FROM feedback_messages), 1));
      SELECT setval('special_login_bonuses_id_seq',    COALESCE((SELECT MAX(id) FROM special_login_bonuses), 1));
      SELECT setval('special_login_bonus_claims_id_seq', COALESCE((SELECT MAX(id) FROM special_login_bonus_claims), 1));
      SELECT setval('event_interim_distributions_id_seq', COALESCE((SELECT MAX(id) FROM event_interim_distributions), 1));
    `);

    // 特記マスタ・リンクテーブル
    await client.query(`
      CREATE TABLE IF NOT EXISTS event_notes (
        id SERIAL PRIMARY KEY,
        name VARCHAR(100) NOT NULL,
        description TEXT,
        icon_url TEXT,
        created_at TIMESTAMPTZ DEFAULT NOW()
      );
      CREATE TABLE IF NOT EXISTS event_note_links (
        event_id INTEGER REFERENCES events(id) ON DELETE CASCADE,
        note_id  INTEGER REFERENCES event_notes(id) ON DELETE CASCADE,
        order_index INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY (event_id, note_id)
      );

      CREATE TABLE IF NOT EXISTS login_bonus_enemies (
        id SERIAL PRIMARY KEY,
        name VARCHAR(100) NOT NULL,
        image_url TEXT NOT NULL,
        created_at TIMESTAMPTZ DEFAULT NOW()
      );
    `);
    await client.query(`
      SELECT setval('login_bonus_enemies_id_seq', COALESCE((SELECT MAX(id) FROM login_bonus_enemies), 1));
    `);
    // デイリーバトル：ユーザーごとの現在の討伐対象とHP
    await client.query(`
      ALTER TABLE users ADD COLUMN IF NOT EXISTS current_boss_enemy_id INTEGER REFERENCES login_bonus_enemies(id) ON DELETE SET NULL;
      ALTER TABLE users ADD COLUMN IF NOT EXISTS current_boss_hp INTEGER;
    `);
    await client.query(`
      SELECT setval('event_notes_id_seq', COALESCE((SELECT MAX(id) FROM event_notes), 1));
    `);

    // 討伐ガチャ（デイリーバトルとは別の期間限定ボス。ガチャを引くことでダメージを与え、討伐でSSRアイコンを確定入手）
    await client.query(`
      CREATE TABLE IF NOT EXISTS special_gacha_enemies (
        id SERIAL PRIMARY KEY,
        name VARCHAR(100) NOT NULL,
        image_url TEXT NOT NULL,
        max_hp INTEGER NOT NULL DEFAULT 28000,
        ssr_icon_id INTEGER REFERENCES gacha_icons(id),
        is_active BOOLEAN DEFAULT TRUE,
        created_at TIMESTAMPTZ DEFAULT NOW()
      );

      CREATE TABLE IF NOT EXISTS user_special_gacha_progress (
        user_id INTEGER REFERENCES users(id) ON DELETE CASCADE,
        enemy_id INTEGER REFERENCES special_gacha_enemies(id) ON DELETE CASCADE,
        current_hp INTEGER NOT NULL,
        ally_small INTEGER NOT NULL DEFAULT 0,
        ally_large INTEGER NOT NULL DEFAULT 0,
        debuff_small INTEGER NOT NULL DEFAULT 0,
        debuff_large INTEGER NOT NULL DEFAULT 0,
        enemybuff_small INTEGER NOT NULL DEFAULT 0,
        enemybuff_large INTEGER NOT NULL DEFAULT 0,
        critup_small INTEGER NOT NULL DEFAULT 0,
        critup_large INTEGER NOT NULL DEFAULT 0,
        defeated_at TIMESTAMPTZ,
        PRIMARY KEY (user_id, enemy_id)
      );
    `);
    // 破壊率（討伐報酬プレビュー追加より後から発生した仕様追加のため既存テーブルにALTERで足す）
    await client.query(`
      ALTER TABLE user_special_gacha_progress ADD COLUMN IF NOT EXISTS destruction_rate NUMERIC(5,1) NOT NULL DEFAULT 100.0;
    `);
    // ギミック（utils/specialGachaGimmicks.js のキー）と、シールドギミック用の残りシールド
    await client.query(`
      ALTER TABLE special_gacha_enemies ADD COLUMN IF NOT EXISTS gimmick VARCHAR(20) NOT NULL DEFAULT 'normal';
      ALTER TABLE user_special_gacha_progress ADD COLUMN IF NOT EXISTS shield INTEGER NOT NULL DEFAULT 0;
      -- その敵に対して引いた10連の回数（管理画面の統計用。列追加前の分は含まれない）
      ALTER TABLE user_special_gacha_progress ADD COLUMN IF NOT EXISTS pull_count INTEGER NOT NULL DEFAULT 0;
      -- ゲージアクション：発動待ちのゲージ攻撃 [{ token, base }]
      ALTER TABLE user_special_gacha_progress ADD COLUMN IF NOT EXISTS pending_gauge JSONB NOT NULL DEFAULT '[]'::jsonb;
      -- 巻き戻しギミック：今の連続回数と、その連続で与えたダメージ（巻き戻されると戻る量）
      ALTER TABLE user_special_gacha_progress ADD COLUMN IF NOT EXISTS rewind_streak INTEGER NOT NULL DEFAULT 0;
      ALTER TABLE user_special_gacha_progress ADD COLUMN IF NOT EXISTS rewind_dmg INTEGER NOT NULL DEFAULT 0;
      -- 管理者のテスト（好きなギミックの敵とポイントなしで戦う）。progress は user_special_gacha_progress の行と同じ形
      CREATE TABLE IF NOT EXISTS special_gacha_tests (
        user_id INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
        gimmick VARCHAR(20) NOT NULL,
        progress JSONB NOT NULL,
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
      -- 遊びモード（本番の敵を倒した人が報酬なしでもう一度戦う）。progress は user_special_gacha_progress の行と同じ形
      CREATE TABLE IF NOT EXISTS special_gacha_plays (
        user_id INTEGER REFERENCES users(id) ON DELETE CASCADE,
        enemy_id INTEGER REFERENCES special_gacha_enemies(id) ON DELETE CASCADE,
        progress JSONB NOT NULL,
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        PRIMARY KEY (user_id, enemy_id)
      );
    `);

    // 結果シェア画像
    await client.query(`
      CREATE TABLE IF NOT EXISTS share_images (
        id VARCHAR(16) PRIMARY KEY,
        image_url TEXT NOT NULL,
        event_name TEXT NOT NULL,
        created_at TIMESTAMPTZ DEFAULT NOW()
      );
    `);

    // お知らせ
    await client.query(`
      CREATE TABLE IF NOT EXISTS announcements (
        id SERIAL PRIMARY KEY,
        title VARCHAR(200) NOT NULL,
        body TEXT NOT NULL,
        link_url TEXT,
        link_label VARCHAR(50),
        image_url TEXT,
        is_active BOOLEAN NOT NULL DEFAULT TRUE,
        modal_start TIMESTAMPTZ,
        modal_end TIMESTAMPTZ,
        created_at TIMESTAMPTZ DEFAULT NOW(),
        updated_at TIMESTAMPTZ DEFAULT NOW()
      );
      ALTER TABLE announcements ADD COLUMN IF NOT EXISTS modal_start TIMESTAMPTZ;
      ALTER TABLE announcements ADD COLUMN IF NOT EXISTS modal_end TIMESTAMPTZ;
      ALTER TABLE announcements ADD COLUMN IF NOT EXISTS link_label VARCHAR(50);
      -- ポップアップ通知の対象：この日時までに登録したユーザーだけ（NULLなら全員）
      ALTER TABLE announcements ADD COLUMN IF NOT EXISTS notify_registered_before TIMESTAMPTZ;
    `);

    // 属性ごとの掲示板（チャット）
    await client.query(`
      CREATE TABLE IF NOT EXISTS chat_messages (
        id SERIAL PRIMARY KEY,
        room VARCHAR(10) NOT NULL,
        user_id INTEGER REFERENCES users(id) ON DELETE CASCADE,
        body TEXT,
        image_url TEXT,
        image_public_id TEXT,
        created_at TIMESTAMPTZ DEFAULT NOW()
      );
      CREATE INDEX IF NOT EXISTS idx_chat_messages_room_id ON chat_messages(room, id);
      ALTER TABLE chat_messages ALTER COLUMN body DROP NOT NULL;
      ALTER TABLE chat_messages ADD COLUMN IF NOT EXISTS image_url TEXT;
      ALTER TABLE chat_messages ADD COLUMN IF NOT EXISTS image_public_id TEXT;
    `);

    // チャート（編成・ターンごとの行動）とそのマスタ（キャラ・スタイル・技）
    await client.query(`
      CREATE TABLE IF NOT EXISTS chart_characters (
        id SERIAL PRIMARY KEY,
        name TEXT NOT NULL UNIQUE,
        sort_order INTEGER DEFAULT 0
      );

      CREATE TABLE IF NOT EXISTS chart_styles (
        id SERIAL PRIMARY KEY,
        character_id INTEGER REFERENCES chart_characters(id) ON DELETE CASCADE,
        name TEXT NOT NULL,
        has_special_skill BOOLEAN DEFAULT FALSE,
        UNIQUE(character_id, name)
      );

      CREATE TABLE IF NOT EXISTS chart_skills (
        id SERIAL PRIMARY KEY,
        character_id INTEGER REFERENCES chart_characters(id) ON DELETE CASCADE,
        name TEXT NOT NULL,
        has_target BOOLEAN DEFAULT FALSE,
        style_id INTEGER REFERENCES chart_styles(id) ON DELETE CASCADE,
        is_special BOOLEAN DEFAULT FALSE
      );

      ALTER TABLE chart_characters ADD COLUMN IF NOT EXISTS abbreviation TEXT;
      ALTER TABLE chart_characters ADD COLUMN IF NOT EXISTS icon_url TEXT;
      ALTER TABLE chart_styles ADD COLUMN IF NOT EXISTS abbreviation TEXT;
      ALTER TABLE chart_skills ADD COLUMN IF NOT EXISTS abbreviation TEXT;

      CREATE TABLE IF NOT EXISTS charts (
        id SERIAL PRIMARY KEY,
        user_id INTEGER REFERENCES users(id) ON DELETE CASCADE,
        event_id INTEGER REFERENCES events(id) ON DELETE CASCADE,
        attribute TEXT NOT NULL,
        title TEXT NOT NULL,
        description TEXT,
        chart_code TEXT NOT NULL UNIQUE,
        created_at TIMESTAMPTZ DEFAULT NOW(),
        updated_at TIMESTAMPTZ DEFAULT NOW()
      );
      -- 非公開（下書き）のチャートは作った本人にしか見えない
      ALTER TABLE charts ADD COLUMN IF NOT EXISTS is_public BOOLEAN NOT NULL DEFAULT FALSE;

      -- チャートのお気に入り（♡）
      CREATE TABLE IF NOT EXISTS chart_favorites (
        user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        chart_id INTEGER NOT NULL REFERENCES charts(id) ON DELETE CASCADE,
        created_at TIMESTAMPTZ DEFAULT NOW(),
        PRIMARY KEY (user_id, chart_id)
      );
      CREATE INDEX IF NOT EXISTS idx_chart_favorites_chart ON chart_favorites(chart_id);

      CREATE TABLE IF NOT EXISTS chart_members (
        id SERIAL PRIMARY KEY,
        chart_id INTEGER REFERENCES charts(id) ON DELETE CASCADE,
        slot INTEGER NOT NULL CHECK (slot BETWEEN 1 AND 6),
        character_id INTEGER REFERENCES chart_characters(id),
        style_id INTEGER REFERENCES chart_styles(id),
        refine_count INTEGER DEFAULT 0 CHECK (refine_count BETWEEN 0 AND 4),
        UNIQUE(chart_id, slot)
      );

      CREATE TABLE IF NOT EXISTS chart_turns (
        id SERIAL PRIMARY KEY,
        chart_id INTEGER REFERENCES charts(id) ON DELETE CASCADE,
        seq_order FLOAT NOT NULL,
        turn_type TEXT NOT NULL CHECK (turn_type IN ('normal','extra','od_pre','od_post','special')),
        od_index INTEGER,
        od_total INTEGER,
        note TEXT
      );

      CREATE TABLE IF NOT EXISTS chart_actions (
        id SERIAL PRIMARY KEY,
        chart_turn_id INTEGER REFERENCES chart_turns(id) ON DELETE CASCADE,
        member_slot INTEGER NOT NULL CHECK (member_slot BETWEEN 1 AND 6),
        skill_id INTEGER REFERENCES chart_skills(id),
        target_slot INTEGER CHECK (target_slot BETWEEN 1 AND 6),
        order_num INTEGER CHECK (order_num BETWEEN 1 AND 3),
        UNIQUE(chart_turn_id, member_slot)
      );
    `);

    // 以下は scripts/ の一回限りマイグレーションで本番に追加済みの定義。
    // DBを作り直した場合にも揃うよう init に集約している（データ移行部分は含めない）
    await client.query(`
      -- scripts/add-score-multiplier.js
      ALTER TABLE events ADD COLUMN IF NOT EXISTS score_multiplier NUMERIC(6,4) DEFAULT 1.0;
      -- 最終配布のポイントの倍率（1 か 2）。EX と同時開催でない回は 2 倍にして、2週間で配る量をそろえられる
      ALTER TABLE events ADD COLUMN IF NOT EXISTS point_multiplier INTEGER NOT NULL DEFAULT 1;
      -- 戦績グラフ用：表示上の種類（計算用の event_type とは別。NULL なら event_type と同じ）と、グラフから外すフラグ
      ALTER TABLE events ADD COLUMN IF NOT EXISTS display_type VARCHAR(20);
      ALTER TABLE events ADD COLUMN IF NOT EXISTS exclude_from_history BOOLEAN NOT NULL DEFAULT FALSE;
      -- scripts/add-video-url.js, add-pending-youtube-url.js
      ALTER TABLE scores ADD COLUMN IF NOT EXISTS video_url TEXT;
      ALTER TABLE scores ADD COLUMN IF NOT EXISTS pending_youtube_url TEXT;
      -- 動画なしで次のスコアを投稿するとき、前の動画をランキングから外すか（投稿画面で本人が選ぶ。承認のときに外す。動画ページの前の動画は残す）
      ALTER TABLE scores ADD COLUMN IF NOT EXISTS pending_drop_video BOOLEAN NOT NULL DEFAULT FALSE;
      ALTER TABLE scores ADD COLUMN IF NOT EXISTS pending_youtube_score INTEGER;
      -- scripts/add-title-tag.js
      ALTER TABLE titles ADD COLUMN IF NOT EXISTS tag VARCHAR(20);
      ALTER TABLE titles ADD COLUMN IF NOT EXISTS sort_order INTEGER;

      -- scripts/add-video-board.js, add-video-board-features.js
      CREATE TABLE IF NOT EXISTS video_board (
        id SERIAL PRIMARY KEY,
        user_id INTEGER NOT NULL REFERENCES users(id),
        event_id INTEGER NOT NULL REFERENCES events(id),
        attribute TEXT NOT NULL,
        video_url TEXT NOT NULL,
        approved_image_url TEXT,
        approved_score INTEGER,
        is_anonymous BOOLEAN DEFAULT false,
        ranking_scope TEXT DEFAULT 'public',
        created_at TIMESTAMPTZ DEFAULT NOW(),
        UNIQUE(user_id, event_id, attribute, video_url)
      );
      ALTER TABLE video_board ADD COLUMN IF NOT EXISTS hidden BOOLEAN DEFAULT false;
      CREATE TABLE IF NOT EXISTS pending_videos (
        id SERIAL PRIMARY KEY,
        user_id INTEGER NOT NULL REFERENCES users(id),
        event_id INTEGER NOT NULL REFERENCES events(id),
        attribute TEXT NOT NULL,
        video_url TEXT NOT NULL,
        status TEXT DEFAULT 'pending',
        admin_note TEXT,
        created_at TIMESTAMPTZ DEFAULT NOW(),
        updated_at TIMESTAMPTZ DEFAULT NOW()
      );

      -- scripts/create-page-views.js
      CREATE TABLE IF NOT EXISTS page_views (
        id SERIAL PRIMARY KEY,
        user_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
        is_internal BOOLEAN NOT NULL DEFAULT FALSE,
        page VARCHAR(200) NOT NULL,
        created_at TIMESTAMP DEFAULT NOW()
      );
      CREATE INDEX IF NOT EXISTS idx_page_views_created ON page_views(created_at);
      CREATE INDEX IF NOT EXISTS idx_page_views_page ON page_views(page, created_at);
    `);

    // 外部最終配布：ボーナス最大値（utils/distribution.js）と、本人に見せる内訳
    await client.query(`
      INSERT INTO settings (key, value) VALUES ('dist_bonus_participation', '250') ON CONFLICT (key) DO NOTHING;
      INSERT INTO settings (key, value) VALUES ('dist_bonus_overall_rank', '250') ON CONFLICT (key) DO NOTHING;
      INSERT INTO settings (key, value) VALUES ('dist_bonus_overall_score', '150') ON CONFLICT (key) DO NOTHING;
      INSERT INTO settings (key, value) VALUES ('dist_bonus_attr_rank', '40') ON CONFLICT (key) DO NOTHING;
      INSERT INTO settings (key, value) VALUES ('dist_bonus_attr_score', '25') ON CONFLICT (key) DO NOTHING;
      -- 共闘目標：目標スコア（全員の合計、100%の値）。NULLなら共闘目標なし
      ALTER TABLE events ADD COLUMN IF NOT EXISTS coop_target BIGINT;
      -- SPイベント（event_type = 'sp'）：お遊びルール。属性なし（scores.attribute は 'SP'）、レート・シーズン・戦績グラフに入れない
      --   sp_rule：high（縛り・高い順）/ near（ニアピン・sp_target に近い順）/ low（ロースコア・低い順）
      --   sp_label：カードの札の文（例：AI操作）。sp_base：ゲームの画面の種類（AIの読み取りの照合に使う）
      ALTER TABLE events ADD COLUMN IF NOT EXISTS sp_rule VARCHAR(10);
      ALTER TABLE events ADD COLUMN IF NOT EXISTS sp_label VARCHAR(40);
      ALTER TABLE events ADD COLUMN IF NOT EXISTS sp_target BIGINT;
      ALTER TABLE events ADD COLUMN IF NOT EXISTS sp_base VARCHAR(20);
      -- SP（SPイベントの通貨。ミッションと SP イベントの順位でもらい、SPガチャとショップで使う）
      ALTER TABLE users ADD COLUMN IF NOT EXISTS sp INTEGER NOT NULL DEFAULT 0;
      CREATE TABLE IF NOT EXISTS sp_history (
        id SERIAL PRIMARY KEY,
        user_id INTEGER REFERENCES users(id) ON DELETE CASCADE,
        amount INTEGER NOT NULL,
        reason TEXT,
        created_at TIMESTAMPTZ DEFAULT NOW()
      );
      CREATE INDEX IF NOT EXISTS sp_history_user_idx ON sp_history (user_id, created_at DESC);
      INSERT INTO settings (key, value) VALUES ('coop_tiers', '[{"pct":100,"pts":100},{"pct":150,"pts":200},{"pct":200,"pts":300}]') ON CONFLICT (key) DO NOTHING;
      -- 属性の自動判定（utils/attrJudge.js）：画像ごとの特徴の数値（承認済みの投稿のものがお手本になる）
      CREATE TABLE IF NOT EXISTS score_vectors (
        image_url TEXT PRIMARY KEY,
        score_id INTEGER REFERENCES scores(id) ON DELETE SET NULL,
        event_type VARCHAR(30),
        roles TEXT[],
        mvp BYTEA NOT NULL,
        icons BYTEA NOT NULL,
        excluded BOOLEAN NOT NULL DEFAULT FALSE,
        created_at TIMESTAMPTZ DEFAULT NOW()
      );
      ALTER TABLE scores ADD COLUMN IF NOT EXISTS attr_check JSONB;
      INSERT INTO settings (key, value) VALUES ('attr_check_mode', 'record') ON CONFLICT (key) DO NOTHING;
      CREATE TABLE IF NOT EXISTS ext_distribution_details (
        event_id INTEGER NOT NULL REFERENCES events(id) ON DELETE CASCADE,
        user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        rank INTEGER NOT NULL,
        total INTEGER NOT NULL,
        breakdown JSONB NOT NULL,
        created_at TIMESTAMPTZ DEFAULT NOW(),
        PRIMARY KEY (event_id, user_id)
      );
    `);

    // レートのシーズン制（utils/seasons.js）：シーズン最初のランク、シーズンごとの水準、締めたシーズン
    await client.query(`
      CREATE TABLE IF NOT EXISTS season_start_ranks (
        season_key VARCHAR(20) NOT NULL,
        user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        start_rank VARCHAR(10) NOT NULL,
        PRIMARY KEY (season_key, user_id)
      );
      CREATE TABLE IF NOT EXISTS season_states (
        season_key VARCHAR(20) NOT NULL,
        user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        level DOUBLE PRECISION NOT NULL,
        events INTEGER NOT NULL DEFAULT 0,
        final_rank VARCHAR(10) NOT NULL,
        updated_at TIMESTAMPTZ DEFAULT NOW(),
        PRIMARY KEY (season_key, user_id)
      );
      CREATE TABLE IF NOT EXISTS seasons_done (
        season_key VARCHAR(20) PRIMARY KEY,
        winner_user_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
        finalized_at TIMESTAMPTZ DEFAULT NOW()
      );
      -- 同じレートのときの順位の決め方：シーズン内の合計（各回の成績を線形変換したものの合計）
      ALTER TABLE season_states ADD COLUMN IF NOT EXISTS total_pt DOUBLE PRECISION NOT NULL DEFAULT 0;
      ALTER TABLE users ADD COLUMN IF NOT EXISTS season_total DOUBLE PRECISION;
      -- シーズンを締めたときに渡した報酬（最終ランクに応じたポイント・LEGEND の称号）。終了の演出で見せる
      ALTER TABLE season_states ADD COLUMN IF NOT EXISTS reward_points INTEGER;
      ALTER TABLE season_states ADD COLUMN IF NOT EXISTS reward_title VARCHAR(100);
      -- 投稿画面の案内（はじめての投稿）を最後まで見た・スキップした
      ALTER TABLE users ADD COLUMN IF NOT EXISTS submit_tour_done BOOLEAN NOT NULL DEFAULT FALSE;
      -- TOP画面の案内（登録したばかりの人向け）を最後まで見た・スキップした
      ALTER TABLE users ADD COLUMN IF NOT EXISTS top_tour_done BOOLEAN NOT NULL DEFAULT FALSE;
    `);

    // 通知（utils/notify.js）：サイト内の通知、プッシュ通知の宛先（端末ごと）、時刻で決まる通知を送った印、種類ごとのプッシュの受け取り設定
    await client.query(`
      CREATE TABLE IF NOT EXISTS notifications (
        id SERIAL PRIMARY KEY,
        user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        kind VARCHAR(20) NOT NULL,
        data JSONB NOT NULL DEFAULT '{}',
        url VARCHAR(300),
        pushed BOOLEAN NOT NULL DEFAULT FALSE,
        read_at TIMESTAMPTZ,
        created_at TIMESTAMPTZ DEFAULT NOW()
      );
      CREATE INDEX IF NOT EXISTS notifications_user_idx ON notifications (user_id, id DESC);
      CREATE INDEX IF NOT EXISTS notifications_unpushed_idx ON notifications (id) WHERE pushed = FALSE;
      CREATE TABLE IF NOT EXISTS push_subscriptions (
        id SERIAL PRIMARY KEY,
        user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        endpoint TEXT NOT NULL UNIQUE,
        p256dh TEXT NOT NULL,
        auth TEXT NOT NULL,
        lang VARCHAR(5) NOT NULL DEFAULT 'ja',
        created_at TIMESTAMPTZ DEFAULT NOW(),
        last_ok_at TIMESTAMPTZ
      );
      CREATE INDEX IF NOT EXISTS push_subscriptions_user_idx ON push_subscriptions (user_id);
      CREATE TABLE IF NOT EXISTS notify_sent (
        key VARCHAR(60) PRIMARY KEY,
        sent_at TIMESTAMPTZ DEFAULT NOW()
      );
      ALTER TABLE users ADD COLUMN IF NOT EXISTS notify_prefs JSONB NOT NULL DEFAULT '{}';
      -- 届かなかったときの理由（送り先のサーバーの返事）
      ALTER TABLE push_subscriptions ADD COLUMN IF NOT EXISTS last_error TEXT;
      ALTER TABLE push_subscriptions ADD COLUMN IF NOT EXISTS last_error_at TIMESTAMPTZ;
      -- ライバル（routes/rivals.js）：自分が登録した相手（相手の許可はいらない・相手には見えない。1人5人まで）
      CREATE TABLE IF NOT EXISTS rivals (
        user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        rival_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        created_at TIMESTAMPTZ DEFAULT NOW(),
        PRIMARY KEY (user_id, rival_id)
      );
      CREATE INDEX IF NOT EXISTS rivals_rival_idx ON rivals (rival_id);
      -- ライバルの画面を最後に見た時刻（トップのボタンの赤い印：これより後に「抜かれた」が来ていたら出す）
      ALTER TABLE users ADD COLUMN IF NOT EXISTS rival_seen_at TIMESTAMPTZ;
      -- ミッション（utils/missions.js）：受け取ったもの。達成したかはスコアなどから毎回求めるので、ここには受け取りだけを残す
      CREATE TABLE IF NOT EXISTS mission_claims (
        user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        mission_key VARCHAR(64) NOT NULL,
        points INTEGER NOT NULL DEFAULT 0,
        claimed_at TIMESTAMPTZ DEFAULT NOW(),
        PRIMARY KEY (user_id, mission_key)
      );
      -- 新規登録ボーナスをミッションに移したとき（1回だけ）：それまでにいた人は登録のときに受け取っているので、受け取り済みにする
      DO $$ BEGIN
        IF NOT EXISTS (SELECT 1 FROM settings WHERE key = 'mission_reg_migrated') THEN
          INSERT INTO mission_claims (user_id, mission_key, points) SELECT id, 'total:reg', 0 FROM users ON CONFLICT DO NOTHING;
          INSERT INTO settings (key, value) VALUES ('mission_reg_migrated', '1');
        END IF;
      END $$;
    `);

    // フレームの種類（utils/frames.js）を frames テーブルにそろえる
    await require('../utils/frames').seedFrames(client);

    console.log('データベース初期化完了');
  } finally {
    client.release();
  }
};

module.exports = initDB;
