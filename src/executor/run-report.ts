import { z } from 'zod';

/**
 * 每個角色的回報至少要有這兩欄，判定只看 status。
 * 其餘欄位由各角色自己的 schema 決定，這裡原樣保留。
 */
export const runReportSchema = z.looseObject({
  status: z.enum(['done', 'needs_decision']),
  summary: z.string().min(1),
});

export type RunReport = z.infer<typeof runReportSchema>;

const stringList = (description: string) => ({
  type: 'array',
  items: { type: 'string' },
  description,
});

/**
 * 暫定的預設回報格式，對應設計文件的範本 D（驗收回報）。
 * 任務契約定案前先用這份，讓單一 agent 的閉環跑得起來。
 */
export const acceptanceReportJsonSchema: Record<string, unknown> = {
  type: 'object',
  properties: {
    status: {
      type: 'string',
      enum: ['done', 'needs_decision'],
      description:
        'done：任務照要求完成。needs_decision：需要人拍板才能繼續，例如權限被拒、需求有歧義、範圍超出任務。',
    },
    summary: { type: 'string', description: '一到三句話說明做了什麼，或卡在哪裡。' },
    completed: stringList('對照任務要求，逐項列出已完成的項目。'),
    files_changed: stringList('新增、修改或刪除的檔案路徑。'),
    evidence: stringList('驗證證據：執行過的指令與結果、讀回的內容。沒驗證就留空，不要寫推測。'),
    unfinished_and_risks: stringList('沒做完的部分與已知限制。'),
    decision_needed: {
      type: 'string',
      description: '需要人決定的事，寫成一個可以直接回答的問題。沒有就填「無」。',
    },
  },
  required: [
    'status',
    'summary',
    'completed',
    'files_changed',
    'evidence',
    'unfinished_and_risks',
    'decision_needed',
  ],
  additionalProperties: false,
};

/** 規劃的回報就是計畫本身：照著做的人看不到規劃時讀過什麼，所以每一欄都要自己站得住。 */
export const planReportSchema = runReportSchema.extend({
  approach: z.string().min(1),
  steps: z
    .array(
      z.object({
        title: z.string().min(1),
        files: z.array(z.string()).default([]),
        details: z.string(),
      }),
    )
    .min(1),
  acceptance_criteria: z.array(z.string()).min(1),
  test_plan: z.array(z.string()).default([]),
  risks: z.array(z.string()).default([]),
  out_of_scope: z.array(z.string()).default([]),
  responses_to_review: z.array(z.string()).default([]),
});

export type PlanReport = z.infer<typeof planReportSchema>;

export const planReportJsonSchema: Record<string, unknown> = {
  type: 'object',
  properties: {
    status: {
      type: 'string',
      enum: ['done', 'needs_decision'],
      description:
        'done：計畫寫好了。needs_decision：需求有歧義、缺少必要的資訊，或任務在這個專案裡做不到，要人先決定才定得出計畫。',
    },
    summary: { type: 'string', description: '一到三句話說明這份計畫怎麼完成任務，或卡在哪裡。' },
    approach: {
      type: 'string',
      description: '做法與關鍵的設計決定，以及為什麼這樣選。考慮過但不採用的做法也寫在這裡。',
    },
    steps: {
      type: 'array',
      description: '實作步驟，照執行的順序。每一步要小到可以單獨確認做對了沒。',
      items: {
        type: 'object',
        properties: {
          title: { type: 'string', description: '這一步要做什麼，一句話。' },
          files: stringList('這一步會新增或修改的檔案路徑。還不確定就給空陣列。'),
          details: {
            type: 'string',
            description: '怎麼做：要改的函式或介面、要沿用的既有寫法、要注意的邊界情況。',
          },
        },
        required: ['title', 'files', 'details'],
        additionalProperties: false,
      },
    },
    acceptance_criteria: stringList(
      '驗收條件，逐條寫成可以實際檢查的敘述。任務說明裡的每一項要求都要對應得到。',
    ),
    test_plan: stringList('要補或要跑的測試：測什麼情況、預期的結果、用哪個指令跑。'),
    risks: stringList('風險、假設，以及查不到或還不確定的地方。沒有就給空陣列。'),
    out_of_scope: stringList('這件任務明確不做的事。沒有就給空陣列。'),
    responses_to_review: stringList(
      '對審核意見的逐條回應：改了什麼，或為什麼不改。第一次規劃給空陣列。',
    ),
    decision_needed: {
      type: 'string',
      description: '需要人決定的事，寫成一個可以直接回答的問題。沒有就填「無」。',
    },
  },
  required: [
    'status',
    'summary',
    'approach',
    'steps',
    'acceptance_criteria',
    'test_plan',
    'risks',
    'out_of_scope',
    'responses_to_review',
    'decision_needed',
  ],
  additionalProperties: false,
};

/** 設計稿最多列幾張要畫的圖。每一張都要算額度，也都要有人看過。 */
export const MAX_REQUESTED_IMAGES = 6;

/** 要畫的圖放在哪：工作目錄底下的相對路徑，PNG 或 JPEG。不收隱藏的資料夾，也不能往上跳。 */
const IMAGE_PATH_PATTERN = '^(?!\\.)(?!.*/\\.)[^/\\\\][^\\\\]*\\.(png|jpe?g)$';

const requestedImageSchema = z.object({
  path: z.string().regex(new RegExp(IMAGE_PATH_PATTERN)),
  width: z.number().int().positive(),
  height: z.number().int().positive(),
  transparent: z.boolean(),
  description: z.string().min(1),
  alt: z.string(),
});

/** 設計的回報是給實作照著做的規格；畫面本身是設計師放在工作目錄裡的 HTML。 */
export const designReportSchema = runReportSchema.extend({
  direction: z.string().min(1),
  screens: z.array(z.object({ file: z.string(), shows: z.string() })).min(1),
  tokens: z.array(z.object({ name: z.string(), value: z.string(), usage: z.string() })).default([]),
  components: z
    .array(z.object({ name: z.string(), spec: z.string(), states: z.array(z.string()) }))
    .default([]),
  responsive: z.array(z.string()).default([]),
  accessibility: z.array(z.string()).default([]),
  images: z.array(requestedImageSchema).max(MAX_REQUESTED_IMAGES).default([]),
  checklist: z.array(z.string()).min(1),
});

export type DesignReport = z.infer<typeof designReportSchema>;

export const designReportJsonSchema: Record<string, unknown> = {
  type: 'object',
  properties: {
    status: {
      type: 'string',
      enum: ['done', 'needs_decision'],
      description:
        'done：設計稿做好了。needs_decision：需求有歧義、缺少必要的資訊，要人先決定才定得出設計。',
    },
    summary: { type: 'string', description: '一到三句話說明設計了什麼，或卡在哪裡。' },
    direction: {
      type: 'string',
      description:
        '設計方向與理由：要讓使用者先看到什麼、沿用了哪些既有的樣式、哪裡刻意不同。考慮過但不採用的方向也寫在這裡。',
    },
    screens: {
      type: 'array',
      description: '設計稿的每一個 HTML 檔，一個檔案一筆。',
      minItems: 1,
      items: {
        type: 'object',
        properties: {
          file: { type: 'string', description: '檔名，例如 list.html。' },
          shows: { type: 'string', description: '這一頁畫的是哪個畫面、哪些狀態。' },
        },
        required: ['file', 'shows'],
        additionalProperties: false,
      },
    },
    tokens: {
      type: 'array',
      description: '顏色、字級、間距、圓角等實際數值。專案已經有的寫既有的名稱。',
      items: {
        type: 'object',
        properties: {
          name: { type: 'string', description: '名稱，例如 --accent。' },
          value: { type: 'string', description: '實際的值。' },
          usage: { type: 'string', description: '用在哪裡。' },
        },
        required: ['name', 'value', 'usage'],
        additionalProperties: false,
      },
    },
    components: {
      type: 'array',
      description: '畫面上每一個要做或要改的元件。',
      items: {
        type: 'object',
        properties: {
          name: { type: 'string', description: '元件或區塊的名稱。' },
          spec: { type: 'string', description: '位置、大小、內容、行為，寫到不看稿子也做得出來。' },
          states: stringList('每種狀態的樣子：一般、滑過、聚焦、按下、停用、空的、載入中、出錯。'),
        },
        required: ['name', 'spec', 'states'],
        additionalProperties: false,
      },
    },
    responsive: stringList('不同寬度下怎麼變：斷點與變化。'),
    accessibility: stringList('對比、鍵盤操作、聚焦樣式、動態效果的要求，寫實際的數值。'),
    images: {
      type: 'array',
      description: '要請繪圖員畫的圖。用現有的圖、SVG 或 CSS 做得到的不要列；沒有就給空陣列。',
      maxItems: MAX_REQUESTED_IMAGES,
      items: {
        type: 'object',
        properties: {
          path: {
            type: 'string',
            pattern: IMAGE_PATH_PATTERN,
            description:
              '存在專案的哪裡，相對於工作目錄，.png 或 .jpg。照專案放靜態檔的慣例，例如 public/images/empty.png。',
          },
          width: { type: 'integer', description: '檔案的寬，像素。顯示尺寸的兩倍。' },
          height: { type: 'integer', description: '檔案的高，像素。顯示尺寸的兩倍。' },
          transparent: { type: 'boolean', description: '需不需要透明背景（要透明就用 .png）。' },
          description: {
            type: 'string',
            description:
              '畫什麼：主體、構圖、風格、用色（寫色碼）、背景。繪圖員只看得到這段文字與設計稿的畫面。',
          },
          alt: { type: 'string', description: '頁面上的替代文字；純裝飾給空字串。' },
        },
        required: ['path', 'width', 'height', 'transparent', 'description', 'alt'],
        additionalProperties: false,
      },
    },
    checklist: {
      ...stringList('做完之後怎麼確認有照設計做：逐條寫成在畫面上看得出對錯的敘述。'),
      minItems: 1,
    },
    decision_needed: {
      type: 'string',
      description: '需要人決定的事，寫成一個可以直接回答的問題。沒有就填「無」。',
    },
  },
  required: [
    'status',
    'summary',
    'direction',
    'screens',
    'tokens',
    'components',
    'responsive',
    'accessibility',
    'images',
    'checklist',
    'decision_needed',
  ],
  additionalProperties: false,
};

export const illustrationReportJsonSchema: Record<string, unknown> = {
  type: 'object',
  properties: {
    status: {
      type: 'string',
      enum: ['done', 'needs_decision'],
      description:
        'done：能畫的都畫完了，不論有沒有缺。needs_decision：一張都畫不了，例如工具不能用。',
    },
    summary: { type: 'string', description: '一到三句話說明畫了哪些、有沒有缺的。' },
    images: {
      type: 'array',
      description: '畫好的圖，一張一筆。',
      items: {
        type: 'object',
        properties: {
          path: { type: 'string', description: '存在哪裡，和清單上的路徑一樣。' },
          notes: {
            type: 'string',
            description: '打開成品之後看到什麼：主體、構圖、背景對不對，哪裡和描述不同。',
          },
        },
        required: ['path', 'notes'],
        additionalProperties: false,
      },
    },
    not_delivered: {
      type: 'array',
      description: '沒有畫出來的圖與原因；都畫好了就給空陣列。',
      items: {
        type: 'object',
        properties: {
          path: { type: 'string', description: '清單上的路徑。' },
          reason: { type: 'string', description: '為什麼沒有畫出來。' },
        },
        required: ['path', 'reason'],
        additionalProperties: false,
      },
    },
    decision_needed: {
      type: 'string',
      description: '需要人決定的事，寫成一個可以直接回答的問題。沒有就填「無」。',
    },
  },
  required: ['status', 'summary', 'images', 'not_delivered', 'decision_needed'],
  additionalProperties: false,
};

const REVIEW_VERDICTS = ['approve', 'request_changes'] as const;
const FINDING_SEVERITIES = ['must_fix', 'should_fix', 'nit'] as const;

/**
 * 審查的回報：共通的兩欄之外，要有明確的結論與逐條的問題。
 * 審查程式改動和審核計畫交的是同一種回報，差別只在看的是什麼。
 */
export const reviewReportSchema = runReportSchema.extend({
  verdict: z.enum(REVIEW_VERDICTS),
  findings: z
    .array(
      z.object({
        severity: z.enum(FINDING_SEVERITIES),
        location: z.string(),
        issue: z.string(),
      }),
    )
    .default([]),
  evidence: z.array(z.string()).default([]),
});

export type ReviewReport = z.infer<typeof reviewReportSchema>;
export type ReviewFinding = ReviewReport['findings'][number];

interface ReviewWording {
  status: string;
  summary: string;
  verdict: string;
  severity: string;
  location: string;
  evidence: string;
}

function reviewJsonSchema(wording: ReviewWording): Record<string, unknown> {
  return {
    type: 'object',
    properties: {
      status: { type: 'string', enum: ['done', 'needs_decision'], description: wording.status },
      summary: { type: 'string', description: wording.summary },
      verdict: { type: 'string', enum: REVIEW_VERDICTS, description: wording.verdict },
      findings: {
        type: 'array',
        description: '逐條列出發現的問題；沒有就給空陣列。',
        items: {
          type: 'object',
          properties: {
            severity: {
              type: 'string',
              enum: FINDING_SEVERITIES,
              description: wording.severity,
            },
            location: { type: 'string', description: wording.location },
            issue: { type: 'string', description: '問題是什麼、為什麼是問題、建議怎麼改。' },
          },
          required: ['severity', 'location', 'issue'],
          additionalProperties: false,
        },
      },
      evidence: stringList(wording.evidence),
      decision_needed: {
        type: 'string',
        description: '需要人決定的事，寫成一個可以直接回答的問題。沒有就填「無」。',
      },
    },
    required: ['status', 'summary', 'verdict', 'findings', 'evidence', 'decision_needed'],
    additionalProperties: false,
  };
}

export const reviewReportJsonSchema = reviewJsonSchema({
  status:
    'done：審查做完了，不論結論是通過還是要修改。needs_decision：沒辦法審查，例如看不到改動、需要的指令被拒。',
  summary: '一到三句話說明審查的結論與主要理由。',
  verdict: 'approve：可以合併。request_changes：有必須先修的問題。沒辦法審查時填 request_changes。',
  severity: 'must_fix：不修不能合併。should_fix：建議修，但不擋合併。nit：小地方，可改可不改。',
  location: '檔案路徑與行號，例如 src/sum.js:12。',
  evidence: '審查時實際做過的檢查：執行過的指令與結果、讀過的檔案。',
});

export const securityReviewReportJsonSchema = reviewJsonSchema({
  status:
    'done：資安審查做完了，不論結論是通過還是要修改。needs_decision：沒辦法審查，例如看不到改動、需要的指令被拒。',
  summary: '一到三句話說明改動碰到哪些信任邊界、結論是什麼。',
  verdict:
    'approve：沒有發現不修不能合併的資安問題。request_changes：有。沒辦法審查時填 request_changes。',
  severity:
    'must_fix：這次的改動讓人現在就利用得了，或洩漏了機密。should_fix：要再加上別的條件才成立，或少了一層該有的防護。nit：小地方，可改可不改。',
  location: '檔案路徑與行號，例如 src/login.js:12。',
  evidence:
    '實際做過的檢查：追過哪些輸入、讀過哪些檔案、執行過的指令與結果。改動之前就有的問題也寫在這裡，開頭標明「既有問題」。',
});

const TEST_VERDICTS = ['pass', 'fail'] as const;

/** 測試的回報：補了哪些測試、實際跑出來的結果、沒過的每一個測試。 */
export const testReportSchema = runReportSchema.extend({
  verdict: z.enum(TEST_VERDICTS),
  tests_added: z.array(z.object({ file: z.string(), covers: z.string() })).default([]),
  failures: z
    .array(
      z.object({
        test: z.string(),
        location: z.string(),
        expected: z.string(),
        actual: z.string(),
        analysis: z.string(),
      }),
    )
    .default([]),
  evidence: z.array(z.string()).default([]),
  not_covered: z.array(z.string()).default([]),
});

export type TestReport = z.infer<typeof testReportSchema>;

export const testReportJsonSchema: Record<string, unknown> = {
  type: 'object',
  properties: {
    status: {
      type: 'string',
      enum: ['done', 'needs_decision'],
      description:
        'done：測試做完了，不論結果是通過還是沒過。needs_decision：沒辦法測試，例如測試跑不起來、需要的指令被拒。',
    },
    summary: { type: 'string', description: '一到三句話說明測了什麼、結果如何。' },
    verdict: {
      type: 'string',
      enum: TEST_VERDICTS,
      description:
        'pass：全部測試（既有的與你新寫的）都實際跑過而且通過。fail：有測試沒通過。沒辦法測試時填 fail。',
    },
    tests_added: {
      type: 'array',
      description: '你新增或修改的測試檔，一個檔案一筆；沒有就給空陣列。',
      items: {
        type: 'object',
        properties: {
          file: { type: 'string', description: '檔案路徑。' },
          covers: { type: 'string', description: '你在這個檔案寫的測試涵蓋了哪些情況。' },
        },
        required: ['file', 'covers'],
        additionalProperties: false,
      },
    },
    failures: {
      type: 'array',
      description: '沒通過的測試，一個測試一筆；全部通過就給空陣列。',
      items: {
        type: 'object',
        properties: {
          test: { type: 'string', description: '測試的名稱。' },
          location: { type: 'string', description: '測試所在的檔案路徑與行號。' },
          expected: { type: 'string', description: '依照任務的要求應該得到什麼。' },
          actual: { type: 'string', description: '實際得到什麼。' },
          analysis: {
            type: 'string',
            description: '你判斷問題出在哪裡，依據是任務說明或驗收條件的哪一句。',
          },
        },
        required: ['test', 'location', 'expected', 'actual', 'analysis'],
        additionalProperties: false,
      },
    },
    evidence: stringList('實際執行過的測試指令與結果：通過幾個、失敗幾個。'),
    not_covered: stringList(
      '任務的要求或驗收條件裡，你沒有寫測試去檢查的項目與原因。沒有就給空陣列。',
    ),
    decision_needed: {
      type: 'string',
      description: '需要人決定的事，寫成一個可以直接回答的問題。沒有就填「無」。',
    },
  },
  required: [
    'status',
    'summary',
    'verdict',
    'tests_added',
    'failures',
    'evidence',
    'not_covered',
    'decision_needed',
  ],
  additionalProperties: false,
};

const CHECK_RESULTS = ['pass', 'fail', 'not_checked'] as const;

/**
 * 最後驗證的回報：核准頁逐條的結果，和探索時看到的問題分開放。
 * 要不要退回由看回報的程式依 checks 判斷，所以不另外要一個結論。
 */
export const finalCheckReportSchema = runReportSchema.extend({
  checks: z.array(
    z.object({ item: z.string(), result: z.enum(CHECK_RESULTS), evidence: z.string() }),
  ),
  observations: z.array(z.object({ issue: z.string(), steps: z.string() })).default([]),
  not_tried: z.array(z.string()).default([]),
});

export type FinalCheckReport = z.infer<typeof finalCheckReportSchema>;

export const finalCheckReportJsonSchema: Record<string, unknown> = {
  type: 'object',
  properties: {
    status: {
      type: 'string',
      enum: ['done', 'needs_decision'],
      description:
        'done：驗證做完了，不論有沒有沒過的。needs_decision：沒辦法開始，例如網址打不開、帳號登不進去，或沒有說要驗哪些。',
    },
    summary: { type: 'string', description: '一到三句話說明驗了什麼、結果如何。' },
    checks: {
      type: 'array',
      description:
        '核准頁的每一條各一筆，有自動測試的也要。沒有核准頁就用簡報給的驗收條件，只做探索就給空陣列。',
      items: {
        type: 'object',
        properties: {
          item: { type: 'string', description: '核准頁上的編號和內容。' },
          result: {
            type: 'string',
            enum: CHECK_RESULTS,
            description: 'pass：實際操作過，結果符合。fail：結果不符合。not_checked：沒驗到。',
          },
          evidence: {
            type: 'string',
            description:
              '截圖路徑、API 回應或看到的結果。fail 寫怎麼重現、預期和實際。not_checked 寫原因。',
          },
        },
        required: ['item', 'result', 'evidence'],
        additionalProperties: false,
      },
    },
    observations: {
      type: 'array',
      description: '探索時看到、但不屬於核准頁任何一條的問題，全部列出來。沒有就給空陣列。',
      items: {
        type: 'object',
        properties: {
          issue: { type: 'string', description: '看到什麼問題，附截圖路徑。' },
          steps: { type: 'string', description: '怎麼重現。' },
        },
        required: ['issue', 'steps'],
        additionalProperties: false,
      },
    },
    not_tried: stringList('探索時打算試、但沒試的項目和原因。沒有就給空陣列。'),
    decision_needed: {
      type: 'string',
      description: '需要人決定的事，寫成一個可以直接回答的問題。沒有就填「無」。',
    },
  },
  required: ['status', 'summary', 'checks', 'observations', 'not_tried', 'decision_needed'],
  additionalProperties: false,
};

export const planReviewReportJsonSchema = reviewJsonSchema({
  status:
    'done：審核做完了，不論結論是通過還是要修改。needs_decision：沒辦法審核，例如看不到程式碼、需要的指令被拒。',
  summary: '一到三句話說明審核的結論與主要理由。',
  verdict:
    'approve：可以照這份計畫開始實作。request_changes：計畫有必須先改的問題。沒辦法審核時填 request_changes。',
  severity: 'must_fix：不改不能開始實作。should_fix：建議改，但不擋實作。nit：小地方，可改可不改。',
  location:
    '問題在計畫的哪一部分，例如 steps[2]、acceptance_criteria；和某個檔案有關就一併寫出路徑。',
  evidence: '審核時實際做過的檢查：讀過的檔案、執行過的指令與結果。',
});
