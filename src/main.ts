import { Subject, Question } from './data/types';
import {
  SUBJECTS,
  QIZHUB_SUBJECTS,
  QIZHUB_CATEGORIES,
  ALL_SUBJECTS,
  getSubjectById,
  loadSubjectQuestions
} from './data/subjects';
import { PEExam } from './data/pe_types';
import { PE_EXAMS, getPEExamById } from './data/pe_exams';
import { peSimulator } from './pe_simulator';

const COMBO_SIZE = 50;

interface SubjectState {
  userAnswers: Record<number, number | number[]>;
  lastWrongQuestionIds: number[];
  pendingRetryQueue: number[];
  currentIndex: number;
  filterMode: 'all' | 'wrong_only';
  activeSubset: string; // 'all' | 'set:0' | 'ch:<chapter>'
}

interface SubjectQuickStats {
  answered: number;
  correct: number;
  wrong: number;
}

function escapeHtml(str: string): string {
  return str
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function optionLetter(idx: number): string {
  return idx >= 0 && idx < 26 ? String.fromCharCode(65 + idx) : `${idx + 1}`;
}

export function isQuestionCorrect(q: Question, userAnswer: number | number[] | undefined): boolean {
  if (userAnswer === undefined) return false;
  
  if (Array.isArray(q.answer)) {
    const targetSet = new Set(q.answer);
    if (Array.isArray(userAnswer)) {
      if (userAnswer.length !== targetSet.size) return false;
      return userAnswer.every(val => targetSet.has(val));
    } else {
      return targetSet.size === 1 && targetSet.has(userAnswer);
    }
  } else {
    if (Array.isArray(userAnswer)) {
      return userAnswer.length === 1 && userAnswer[0] === q.answer;
    }
    return userAnswer === q.answer;
  }
}

function isQuestionGraded(
  q: Question,
  userAnswer: number | number[] | undefined,
  forcedGradedIds?: Set<number>
): boolean {
  if (userAnswer === undefined) return false;
  if (!Array.isArray(q.answer)) return true;
  if (forcedGradedIds?.has(q.id)) return true;
  const chosenCount = Array.isArray(userAnswer) ? userAnswer.length : 1;
  return chosenCount >= q.answer.length;
}

class AppRouter {
  private activeSubject: Subject | null = null;
  private activeComboSubject: Subject | null = null;
  private comboHubMode: 'sets' | 'chapters' = 'sets';
  private activePEExam: PEExam | null = null;
  private currentPEQIndex: number = 0;
  private currentHomeFolder: 'all' | 'qizhub' | 'sba301' | 'dbi202' | 'hcm202' = 'all';
  private currentDBISubfolder: 'all' | 'fe' | 'pe' = 'all';
  private searchQuery: string = '';
  private selectedCategory: string = 'all';
  private sortBy: 'questions_desc' | 'code_asc' | 'title_asc' | 'progress' = 'questions_desc';

  private peUserCodeMap: Record<number, string> = {};
  private peUserDraftMap: Record<number, string> = {};
  private isHintShowingMap: Record<number, boolean> = {};

  private subjectStates: Record<string, SubjectState> = {};
  private forcedGradedMap: Record<string, Set<number>> = {};

  constructor() {
    this.initSubjectStates();
    this.initEventListeners();
    this.initKeyboardListeners();
    this.handleRoute();
  }

  private initSubjectStates() {
    for (const sub of ALL_SUBJECTS) {
      this.subjectStates[sub.id] = this.loadSubjectState(sub.id);
    }
  }

  private loadSubjectState(subjectId: string): SubjectState {
    try {
      const savedAnswers = localStorage.getItem(`quiz_${subjectId}_answers`);
      const savedWrong = localStorage.getItem(`quiz_${subjectId}_wrong_ids`);
      const savedIndex = localStorage.getItem(`quiz_${subjectId}_current_index`);
      const savedQueue = localStorage.getItem(`quiz_${subjectId}_retry_queue`);

      return {
        userAnswers: savedAnswers ? JSON.parse(savedAnswers) : {},
        lastWrongQuestionIds: savedWrong ? JSON.parse(savedWrong) : [],
        pendingRetryQueue: savedQueue ? JSON.parse(savedQueue) : [],
        currentIndex: savedIndex ? parseInt(savedIndex, 10) || 0 : 0,
        filterMode: 'all',
        activeSubset: 'all'
      };
    } catch (e) {
      return {
        userAnswers: {},
        lastWrongQuestionIds: [],
        pendingRetryQueue: [],
        currentIndex: 0,
        filterMode: 'all',
        activeSubset: 'all'
      };
    }
  }

  private getForcedGradedSet(subjectId: string): Set<number> {
    if (!this.forcedGradedMap[subjectId]) {
      this.forcedGradedMap[subjectId] = new Set<number>();
    }
    return this.forcedGradedMap[subjectId];
  }

  private getSubjectQuickStats(sub: Subject): SubjectQuickStats {
    const state = this.subjectStates[sub.id];
    const answeredCount = state ? Object.keys(state.userAnswers).length : 0;

    if (sub.questions.length > 0 && state) {
      const forced = this.getForcedGradedSet(sub.id);
      let gradedAnswered = 0;
      let correctCount = 0;
      let wrongCount = 0;
      sub.questions.forEach(q => {
        const uAns = state.userAnswers[q.id];
        if (isQuestionGraded(q, uAns, forced)) {
          gradedAnswered++;
          if (isQuestionCorrect(q, uAns)) correctCount++;
          else wrongCount++;
        }
      });
      return { answered: gradedAnswered, correct: correctCount, wrong: wrongCount };
    }

    // For lazy-loaded subjects whose JSON hasn't been fetched yet, read cached summary stats
    try {
      const raw = localStorage.getItem(`quiz_${sub.id}_stats`);
      if (raw) {
        const parsed = JSON.parse(raw) as SubjectQuickStats;
        return {
          answered: parsed.answered ?? answeredCount,
          correct: parsed.correct ?? 0,
          wrong: parsed.wrong ?? 0
        };
      }
    } catch {
      // ignore
    }

    const wrongFallback = state ? state.lastWrongQuestionIds.length : 0;
    return {
      answered: answeredCount,
      correct: Math.max(0, answeredCount - wrongFallback),
      wrong: wrongFallback
    };
  }

  private saveSubjectState(subjectId: string) {
    const state = this.subjectStates[subjectId];
    if (!state) return;
    try {
      localStorage.setItem(`quiz_${subjectId}_answers`, JSON.stringify(state.userAnswers));
      localStorage.setItem(`quiz_${subjectId}_wrong_ids`, JSON.stringify(state.lastWrongQuestionIds));
      localStorage.setItem(`quiz_${subjectId}_current_index`, state.currentIndex.toString());
      localStorage.setItem(`quiz_${subjectId}_retry_queue`, JSON.stringify(state.pendingRetryQueue));

      const sub = getSubjectById(subjectId);
      if (sub && sub.questions.length > 0) {
        const forced = this.getForcedGradedSet(subjectId);
        let answered = 0;
        let correct = 0;
        let wrong = 0;
        sub.questions.forEach(q => {
          const uAns = state.userAnswers[q.id];
          if (isQuestionGraded(q, uAns, forced)) {
            answered++;
            if (isQuestionCorrect(q, uAns)) correct++;
            else wrong++;
          }
        });
        const stats: SubjectQuickStats = { answered, correct, wrong };
        localStorage.setItem(`quiz_${subjectId}_stats`, JSON.stringify(stats));
      }
    } catch (e) {
      console.error(`Failed to save state for ${subjectId}:`, e);
    }
  }

  private initEventListeners() {
    window.addEventListener('hashchange', () => this.handleRoute());

    document.getElementById('btn-back-home')?.addEventListener('click', () => {
      if (this.activeSubject && this.activeSubject.totalQuestions > COMBO_SIZE) {
        window.location.hash = `#subject?id=${encodeURIComponent(this.activeSubject.id)}`;
      } else {
        window.location.hash = '#home';
      }
    });

    document.getElementById('btn-pe-back-home')?.addEventListener('click', () => {
      window.location.hash = '#home';
    });

    document.getElementById('btn-reset-all')?.addEventListener('click', () => this.resetAll());
    document.getElementById('btn-retry-wrong')?.addEventListener('click', () => this.retryWrong());

    document.getElementById('btn-show-all-mode')?.addEventListener('click', () => {
      if (!this.activeSubject) return;
      const state = this.subjectStates[this.activeSubject.id];
      state.filterMode = 'all';
      state.currentIndex = 0;
      this.renderQuizView();
    });

    document.getElementById('btn-prev')?.addEventListener('click', () => this.prevQuestion());
    document.getElementById('btn-next')?.addEventListener('click', () => this.nextQuestion());

    // Home Navigation Listeners
    document.querySelectorAll('#home-subject-nav .nav-folder-btn').forEach(btn => {
      btn.addEventListener('click', (e) => {
        const folder = (e.currentTarget as HTMLElement).getAttribute('data-folder') as 'all' | 'qizhub' | 'sba301' | 'dbi202' | 'hcm202';
        if (folder) {
          this.activeComboSubject = null;
          this.currentHomeFolder = folder;
          this.currentDBISubfolder = 'all';
          if (window.location.hash.startsWith('#subject')) {
            window.location.hash = '#home';
          } else {
            this.renderHomeView();
          }
        }
      });
    });

    const searchInput = document.getElementById('subject-search-input') as HTMLInputElement | null;
    searchInput?.addEventListener('input', () => {
      this.searchQuery = searchInput.value.trim();
      this.renderHomeView();
    });

    const sortSelect = document.getElementById('subject-sort-select') as HTMLSelectElement | null;
    sortSelect?.addEventListener('change', () => {
      this.sortBy = sortSelect.value as 'questions_desc' | 'code_asc' | 'title_asc' | 'progress';
      this.renderHomeView();
    });

    const subsetSelect = document.getElementById('quiz-subset-select') as HTMLSelectElement | null;
    subsetSelect?.addEventListener('change', () => {
      if (!this.activeSubject) return;
      const newSubset = subsetSelect.value || 'all';
      const state = this.getCurrentState();
      state.activeSubset = newSubset;
      state.filterMode = 'all';
      state.currentIndex = 0;
      this.saveSubjectState(this.activeSubject.id);
      const targetHash = `#quiz?subject=${encodeURIComponent(this.activeSubject.id)}&subset=${encodeURIComponent(newSubset)}`;
      if (window.location.hash !== targetHash) {
        window.location.hash = targetHash;
      } else {
        this.renderQuizView();
      }
    });

    document.querySelectorAll('#dbi-subfolder-nav .subfolder-tab').forEach(btn => {
      btn.addEventListener('click', (e) => {
        const subfolder = (e.currentTarget as HTMLElement).getAttribute('data-subfolder') as 'all' | 'fe' | 'pe';
        if (subfolder) {
          this.currentDBISubfolder = subfolder;
          this.renderHomeView();
        }
      });
    });

    document.getElementById('btn-home-back')?.addEventListener('click', () => {
      if (this.activeComboSubject) {
        this.activeComboSubject = null;
        window.location.hash = '#home';
        return;
      }
      if (this.currentDBISubfolder !== 'all') {
        this.currentDBISubfolder = 'all';
      } else {
        this.currentHomeFolder = 'all';
      }
      this.renderHomeView();
    });

    // PE Simulator Listeners
    document.getElementById('btn-toggle-hint')?.addEventListener('click', () => this.togglePEHint());
    document.getElementById('btn-run-sql')?.addEventListener('click', () => this.runCurrentSQL());
    document.getElementById('btn-submit-pe')?.addEventListener('click', () => this.submitCurrentPE());
    document.getElementById('btn-reset-pe-db')?.addEventListener('click', () => {
      peSimulator.resetDatabase();
      this.renderPESchemaInspector();
      
      const outContainer = document.getElementById('pe-output-container');
      if (outContainer) {
        outContainer.innerHTML = '<p class="pe-empty-text">Đã reset CSDL về trạng thái gốc! Nhấn "▶️ Chạy Lệnh" để kiểm tra.</p>';
      }

      // Show toast notification
      const existingToast = document.querySelector('.pe-toast-notification');
      if (existingToast) existingToast.remove();

      const toast = document.createElement('div');
      toast.className = 'pe-toast-notification';
      toast.innerHTML = '🔄 <strong>Đã Reset CSDL!</strong> Toàn bộ bảng và dữ liệu mẫu đã được khôi phục về trạng thái ban đầu.';
      document.body.appendChild(toast);

      setTimeout(() => {
        toast.classList.add('fade-out');
        setTimeout(() => toast.remove(), 300);
      }, 2500);
    });

    document.getElementById('btn-copy-db-script')?.addEventListener('click', () => {
      const script = peSimulator.getCurrentExamScript();
      if (!script) return;

      navigator.clipboard.writeText(script).then(() => {
        const existingToast = document.querySelector('.pe-toast-notification');
        if (existingToast) existingToast.remove();

        const toast = document.createElement('div');
        toast.className = 'pe-toast-notification';
        toast.innerHTML = '📋 <strong>Đã copy Script T-SQL!</strong> Bạn có thể mở SSMS (SQL Server Management Studio) và Paste (Ctrl+V) để chạy tạo CSDL ngay.';
        document.body.appendChild(toast);

        setTimeout(() => {
          toast.classList.add('fade-out');
          setTimeout(() => toast.remove(), 300);
        }, 3000);
      }).catch(() => {
        alert('Không thể tự động sao chép. Vui lòng thử lại.');
      });
    });
  }

  private initKeyboardListeners() {
    window.addEventListener('keydown', (e: KeyboardEvent) => {
      if (['INPUT', 'TEXTAREA'].includes((e.target as HTMLElement)?.tagName)) {
        if (e.ctrlKey && e.key === 'Enter') {
          e.preventDefault();
          this.runCurrentSQL();
        }
        return;
      }

      if (this.activeSubject) {
        if (e.key === 'Escape') {
          if (this.activeSubject.totalQuestions > COMBO_SIZE) {
            window.location.hash = `#subject?id=${encodeURIComponent(this.activeSubject.id)}`;
          } else {
            window.location.hash = '#home';
          }
          return;
        }

        const activeQuestions = this.getActiveQuestions();
        if (activeQuestions.length === 0) return;

        switch (e.key) {
          case 'ArrowLeft':
            e.preventDefault();
            this.prevQuestion();
            break;

          case 'ArrowRight':
            e.preventDefault();
            this.nextQuestion();
            break;

          case '1':
          case 'Numpad1':
          case 'a':
          case 'A':
            this.selectAnswerForCurrent(0);
            break;

          case '2':
          case 'Numpad2':
          case 'b':
          case 'B':
            this.selectAnswerForCurrent(1);
            break;

          case '3':
          case 'Numpad3':
          case 'c':
          case 'C':
            this.selectAnswerForCurrent(2);
            break;

          case '4':
          case 'Numpad4':
          case 'd':
          case 'D':
            this.selectAnswerForCurrent(3);
            break;

          case '5':
          case 'Numpad5':
          case 'e':
          case 'E':
            this.selectAnswerForCurrent(4);
            break;

          case '6':
          case 'Numpad6':
          case 'f':
          case 'F':
            this.selectAnswerForCurrent(5);
            break;
        }
      }
    });
  }

  private async handleRoute() {
    const hash = window.location.hash || '#home';

    if (hash.startsWith('#quiz')) {
      const params = new URLSearchParams(hash.replace(/^#quiz\??/, ''));
      const subjectId = params.get('subject') || 'sba301';
      const subsetParam = params.get('subset');
      const subject = getSubjectById(subjectId);

      if (subject) {
        this.activeSubject = subject;
        this.activePEExam = null;
        const state = this.getCurrentState();
        if (subsetParam !== null) {
          if (state.activeSubset !== subsetParam) {
            state.activeSubset = subsetParam;
            state.filterMode = 'all';
            state.currentIndex = 0;
          }
        }
        await this.showQuizView();
        return;
      }
    } else if (hash.startsWith('#subject')) {
      const params = new URLSearchParams(hash.replace(/^#subject\??/, ''));
      const subjectId = params.get('id') || '';
      const subject = getSubjectById(subjectId);

      if (subject) {
        this.activeSubject = null;
        this.activePEExam = null;
        this.activeComboSubject = subject;
        this.comboHubMode = 'sets';
        this.showHomeView();
        // Background-load questions so each combo card shows exact correct/wrong & chapter list
        if (subject.questions.length === 0 && subject.dataUrl) {
          loadSubjectQuestions(subject)
            .then(() => {
              if (this.activeComboSubject?.id === subject.id && !this.activeSubject && !this.activePEExam) {
                this.renderHomeView();
              }
            })
            .catch(() => {
              // ignore silent background prefetch error
            });
        }
        return;
      }
    } else if (hash.startsWith('#pe')) {
      const params = new URLSearchParams(hash.replace(/^#pe\??/, ''));
      const examId = params.get('exam') || 'pe_exam1';
      const peExam = getPEExamById(examId);

      if (peExam) {
        this.activeSubject = null;
        this.activeComboSubject = null;
        this.activePEExam = peExam;
        this.showPEView();
        return;
      }
    }

    this.activeSubject = null;
    this.activeComboSubject = null;
    this.activePEExam = null;
    this.showHomeView();
  }

  private showHomeView() {
    document.getElementById('home-view')?.classList.remove('hidden');
    document.getElementById('quiz-view')?.classList.add('hidden');
    document.getElementById('pe-view')?.classList.add('hidden');

    document.title = 'FPTU Quiz Hub - Hệ Thống Ôn Thi Trắc Nghiệm & PE';
    this.renderHomeView();
  }

  private async showQuizView() {
    document.getElementById('home-view')?.classList.add('hidden');
    document.getElementById('quiz-view')?.classList.remove('hidden');
    document.getElementById('pe-view')?.classList.add('hidden');

    if (!this.activeSubject) return;
    const targetSubject = this.activeSubject;
    document.title = `${targetSubject.code} - ${targetSubject.title}`;

    // Lazy-load questions for QizHub subjects if not yet loaded
    if (targetSubject.questions.length === 0 && targetSubject.dataUrl) {
      this.renderQuizLoading(targetSubject);
      try {
        await loadSubjectQuestions(targetSubject);
      } catch (err) {
        if (this.activeSubject?.id === targetSubject.id) {
          this.renderQuizLoadError(targetSubject, err);
        }
        return;
      }
    }

    // Abort if user navigated away while loading
    if (this.activeSubject?.id !== targetSubject.id) return;

    this.populateQuizSubsetSelector(targetSubject);
    this.renderQuizView();
  }

  private renderQuizLoading(sub: Subject) {
    const quizBadge = document.getElementById('quiz-subject-badge');
    const quizTitle = document.getElementById('quiz-subject-title');
    const quizSubtitle = document.getElementById('quiz-subject-subtitle');
    if (quizBadge) {
      quizBadge.textContent = `${sub.icon} ${sub.code}`;
      quizBadge.className = `logo-badge ${sub.badgeClass}`;
    }
    if (quizTitle) quizTitle.textContent = sub.title;
    if (quizSubtitle) {
      quizSubtitle.innerHTML = `Mã môn: <span>${escapeHtml(sub.code)}</span> • ${sub.totalQuestions} câu`;
    }
    const grid = document.getElementById('question-grid');
    if (grid) grid.innerHTML = '';
    const subsetBox = document.getElementById('quiz-subset-box');
    subsetBox?.classList.add('hidden');

    const container = document.getElementById('questions-container');
    if (container) {
      container.innerHTML = `
        <div class="card quiz-loading-card">
          <div class="loading-spinner"></div>
          <h3>Đang tải ngân hàng câu hỏi ${escapeHtml(sub.code)}...</h3>
          <p>${sub.totalQuestions} câu hỏi kèm lời giải chi tiết</p>
        </div>
      `;
    }
  }

  private renderQuizLoadError(sub: Subject, err: unknown) {
    const container = document.getElementById('questions-container');
    if (!container) return;
    const msg = err instanceof Error ? err.message : String(err);
    container.innerHTML = `
      <div class="card quiz-loading-card">
        <h3>⚠️ Không thể tải dữ liệu môn ${escapeHtml(sub.code)}</h3>
        <p>${escapeHtml(msg)}</p>
        <button id="btn-retry-load-subject" class="btn btn-primary" style="margin-top: 1rem;">Thử tải lại</button>
      </div>
    `;
    document.getElementById('btn-retry-load-subject')?.addEventListener('click', () => {
      this.showQuizView();
    });
  }

  private populateQuizSubsetSelector(sub: Subject) {
    const box = document.getElementById('quiz-subset-box');
    const select = document.getElementById('quiz-subset-select') as HTMLSelectElement | null;
    if (!box || !select) return;

    const chapters: string[] = [];
    const chapterCounts: Record<string, number> = {};
    for (const q of sub.questions) {
      if (q.chapter) {
        if (!chapterCounts[q.chapter]) {
          chapters.push(q.chapter);
          chapterCounts[q.chapter] = 0;
        }
        chapterCounts[q.chapter]++;
      }
    }

    const total = sub.questions.length;
    const hasSets = total > 50;
    const hasMultipleChapters = chapters.length > 1;

    if (!hasSets && !hasMultipleChapters) {
      box.classList.add('hidden');
      select.innerHTML = '';
      this.getCurrentState().activeSubset = 'all';
      return;
    }

    box.classList.remove('hidden');
    let html = `<option value="all">📚 Toàn bộ ngân hàng (${total} câu)</option>`;

    if (hasSets) {
      html += `<optgroup label="Chia theo bộ đề 50 câu">`;
      const setCount = Math.ceil(total / 50);
      for (let i = 0; i < setCount; i++) {
        const start = i * 50 + 1;
        const end = Math.min(total, (i + 1) * 50);
        html += `<option value="set:${i}">📝 Bộ đề ${i + 1} (Câu ${start} – ${end})</option>`;
      }
      html += `</optgroup>`;
    }

    if (hasMultipleChapters) {
      html += `<optgroup label="Lọc theo chủ đề / chương (${chapters.length})">`;
      chapters.forEach(ch => {
        html += `<option value="ch:${escapeHtml(ch)}">📖 ${escapeHtml(ch)} (${chapterCounts[ch]} câu)</option>`;
      });
      html += `</optgroup>`;
    }

    select.innerHTML = html;
    const state = this.getCurrentState();
    const validValues = new Set(Array.from(select.options).map(o => o.value));
    if (!validValues.has(state.activeSubset)) {
      state.activeSubset = 'all';
    }
    select.value = state.activeSubset;
  }

  private async showPEView() {
    document.getElementById('home-view')?.classList.add('hidden');
    document.getElementById('quiz-view')?.classList.add('hidden');
    document.getElementById('pe-view')?.classList.remove('hidden');

    if (this.activePEExam) {
      document.title = `${this.activePEExam.code} - Giả Lập Thi PE SQL`;
      await peSimulator.loadExam(this.activePEExam);
      this.currentPEQIndex = 0;
      this.renderPEWorkbench();
    }
  }

  /* ==================== HOME VIEW RENDERING ==================== */
  private renderHomeView() {
    const subjectsGrid = document.getElementById('subjects-grid');
    const titleElem = document.getElementById('home-section-title');
    const subtitleElem = document.getElementById('home-section-subtitle');
    const breadcrumbBar = document.getElementById('home-breadcrumb-bar');
    const breadcrumb = document.getElementById('home-breadcrumb');
    const dbiSubfolderNav = document.getElementById('dbi-subfolder-nav');
    if (!subjectsGrid) return;

    // Update Top Subject Tabs Active State
    document.querySelectorAll('#home-subject-nav .nav-folder-btn').forEach(btn => {
      if (!this.activeComboSubject && btn.getAttribute('data-folder') === this.currentHomeFolder) {
        btn.classList.add('active');
      } else {
        btn.classList.remove('active');
      }
    });

    // Update DBI Subfolder Tabs Active State
    if (!this.activeComboSubject && this.currentHomeFolder === 'dbi202') {
      dbiSubfolderNav?.classList.remove('hidden');
      document.querySelectorAll('#dbi-subfolder-nav .subfolder-tab').forEach(btn => {
        if (btn.getAttribute('data-subfolder') === this.currentDBISubfolder) {
          btn.classList.add('active');
        } else {
          btn.classList.remove('active');
        }
      });
    } else {
      dbiSubfolderNav?.classList.add('hidden');
    }

    // Show/hide QizHub search & category controls
    const qizhubControls = document.getElementById('qizhub-controls-bar');
    if (!this.activeComboSubject && (this.currentHomeFolder === 'all' || this.currentHomeFolder === 'qizhub')) {
      qizhubControls?.classList.remove('hidden');
      this.renderCategoryPills();
    } else {
      qizhubControls?.classList.add('hidden');
    }

    // Update Breadcrumbs
    if (this.activeComboSubject) {
      breadcrumbBar?.classList.remove('hidden');
      if (breadcrumb) {
        breadcrumb.innerHTML = `<span style="cursor:pointer;" id="bc-home-root">Trang Chủ</span> <span class="bc-sep">/</span> <span class="bc-curr">${escapeHtml(this.activeComboSubject.icon)} ${escapeHtml(this.activeComboSubject.code)} — Chọn Combo Luyện Thi</span>`;
        document.getElementById('bc-home-root')?.addEventListener('click', () => {
          this.activeComboSubject = null;
          window.location.hash = '#home';
        });
      }
    } else if (this.currentHomeFolder === 'all') {
      breadcrumbBar?.classList.add('hidden');
    } else {
      breadcrumbBar?.classList.remove('hidden');
      if (breadcrumb) {
        if (this.currentHomeFolder === 'qizhub') {
          breadcrumb.innerHTML = `<span>Trang Chủ</span> <span class="bc-sep">/</span> <span class="bc-curr">📚 Thư Viện 133 Môn Học</span>`;
        } else if (this.currentHomeFolder === 'sba301') {
          breadcrumb.innerHTML = `<span>Trang Chủ</span> <span class="bc-sep">/</span> <span class="bc-curr">SBA301 (ReactJS)</span>`;
        } else if (this.currentHomeFolder === 'hcm202') {
          breadcrumb.innerHTML = `<span>Trang Chủ</span> <span class="bc-sep">/</span> <span class="bc-curr">⭐ HCM202 (Tư Tưởng Hồ Chí Minh)</span>`;
        } else if (this.currentHomeFolder === 'dbi202') {
          if (this.currentDBISubfolder === 'all') {
            breadcrumb.innerHTML = `<span>Trang Chủ</span> <span class="bc-sep">/</span> <span class="bc-curr">DBI202 (Cơ Sở Dữ Liệu)</span>`;
          } else if (this.currentDBISubfolder === 'fe') {
            breadcrumb.innerHTML = `<span style="cursor:pointer;" id="bc-dbi-root">Trang Chủ / DBI202</span> <span class="bc-sep">/</span> <span class="bc-curr">Đề FE (Trắc Nghiệm)</span>`;
            document.getElementById('bc-dbi-root')?.addEventListener('click', () => {
              this.currentDBISubfolder = 'all';
              this.renderHomeView();
            });
          } else if (this.currentDBISubfolder === 'pe') {
            breadcrumb.innerHTML = `<span style="cursor:pointer;" id="bc-dbi-root">Trang Chủ / DBI202</span> <span class="bc-sep">/</span> <span class="bc-curr">Đề PE (Thực Hành SQL)</span>`;
            document.getElementById('bc-dbi-root')?.addEventListener('click', () => {
              this.currentDBISubfolder = 'all';
              this.renderHomeView();
            });
          }
        }
      }
    }

    subjectsGrid.innerHTML = '';

    // Calculate Global Stats across ALL subjects (builtin + 133 QizHub)
    let totalAllQuestions = 0;
    let totalAllCompleted = 0;
    let totalAllCorrect = 0;

    ALL_SUBJECTS.forEach(sub => {
      const stats = this.getSubjectQuickStats(sub);
      totalAllQuestions += sub.totalQuestions;
      totalAllCompleted += stats.answered;
      totalAllCorrect += stats.correct;
    });

    // Update Global Overview Stats
    const totalSubsElem = document.getElementById('home-total-subjects');
    const totalQElem = document.getElementById('global-total-questions');
    const compQElem = document.getElementById('global-completed-questions');
    const rateQElem = document.getElementById('global-correct-rate');
    const uniqueSubjectHubCount = 3 + QIZHUB_SUBJECTS.length; // SBA301, DBI202, HCM202 + 133 QizHub
    if (totalSubsElem) totalSubsElem.textContent = `${uniqueSubjectHubCount} môn`;
    if (totalQElem) totalQElem.textContent = totalAllQuestions.toLocaleString('vi-VN');
    if (compQElem) compQElem.textContent = totalAllCompleted.toLocaleString('vi-VN');
    if (rateQElem) {
      const rate = totalAllCompleted > 0 ? Math.round((totalAllCorrect / totalAllCompleted) * 100) : 0;
      rateQElem.textContent = `${rate}%`;
    }

    // ================== CASE 0: SUBJECT COMBO HUB VIEW ==================
    if (this.activeComboSubject) {
      this.renderSubjectComboHub(this.activeComboSubject, subjectsGrid, titleElem, subtitleElem);
      return;
    }

    // ================== CASE 1: ALL SUBJECTS VIEW ==================
    if (this.currentHomeFolder === 'all') {
      if (titleElem) titleElem.textContent = `Danh Sách Môn Học (${uniqueSubjectHubCount} Môn)`;
      if (subtitleElem) subtitleElem.textContent = `3 môn trọng tâm FPT (kèm giả lập PE SQL) + 133 môn học ngân hàng trắc nghiệm (${QIZHUB_SUBJECTS.reduce((a, b) => a + b.totalQuestions, 0).toLocaleString('vi-VN')} câu có lời giải)`;

      const query = this.searchQuery.toLowerCase();
      const showFeatured = this.selectedCategory === 'all' && (
        !query ||
        'sba301 reactjs'.includes(query) ||
        'dbi202 co so du lieu database sql'.includes(query) ||
        'hcm202 tu tuong ho chi minh'.includes(query)
      );

      let displayedCount = 0;

      if (showFeatured) {
        if (!query || 'sba301 reactjs lập trình frontend'.includes(query)) {
          const sbaSub = SUBJECTS.find(s => s.id === 'sba301');
          if (sbaSub) {
            subjectsGrid.appendChild(this.createQuizCardElement(sbaSub));
            displayedCount++;
          }
        }

        if (!query || 'dbi202 database cơ sở dữ liệu sql pe fe'.includes(query)) {
          subjectsGrid.appendChild(this.createDBIMasterCard());
          displayedCount++;
        }

        if (!query || 'hcm202 tư tưởng hồ chí minh'.includes(query)) {
          const hcmSub = SUBJECTS.find(s => s.id === 'hcm202');
          if (hcmSub) {
            subjectsGrid.appendChild(this.createQuizCardElement(hcmSub));
            displayedCount++;
          }
        }
      }

      const filteredQizHub = this.getFilteredQizHubSubjects();
      if (showFeatured && filteredQizHub.length > 0) {
        const divider = document.createElement('div');
        divider.className = 'home-section-divider';
        divider.innerHTML = `
          <div class="section-divider-left">
            <span class="section-divider-badge">📚 THƯ VIỆN MỞ RỘNG</span>
            <h3>${filteredQizHub.length} Môn Học Ngân Hàng Câu Hỏi (${filteredQizHub.reduce((a, s) => a + s.totalQuestions, 0).toLocaleString('vi-VN')} câu)</h3>
          </div>
          <span class="section-divider-hint">Mỗi môn hỗ trợ chia bộ đề 50 câu & lọc theo chương</span>
        `;
        subjectsGrid.appendChild(divider);
      }

      filteredQizHub.forEach(sub => {
        subjectsGrid.appendChild(this.createQuizCardElement(sub));
        displayedCount++;
      });

      const resCountElem = document.getElementById('subject-result-count');
      if (resCountElem) resCountElem.textContent = `${displayedCount} môn`;

      if (displayedCount === 0) {
        subjectsGrid.innerHTML = this.renderEmptySearchState();
      }
      return;
    }

    // ================== CASE 1B: QIZHUB 133-SUBJECT LIBRARY VIEW ==================
    if (this.currentHomeFolder === 'qizhub') {
      const filteredQizHub = this.getFilteredQizHubSubjects();
      const totalQInFiltered = filteredQizHub.reduce((acc, s) => acc + s.totalQuestions, 0);
      if (titleElem) titleElem.textContent = `Thư Viện 133 Môn Học`;
      if (subtitleElem) subtitleElem.textContent = `Đang hiển thị ${filteredQizHub.length} / ${QIZHUB_SUBJECTS.length} môn (${totalQInFiltered.toLocaleString('vi-VN')} câu hỏi kèm lời giải tiếng Việt)`;

      const resCountElem = document.getElementById('subject-result-count');
      if (resCountElem) resCountElem.textContent = `${filteredQizHub.length} / ${QIZHUB_SUBJECTS.length} môn`;

      if (filteredQizHub.length === 0) {
        subjectsGrid.innerHTML = this.renderEmptySearchState();
        return;
      }

      filteredQizHub.forEach(sub => {
        subjectsGrid.appendChild(this.createQuizCardElement(sub));
      });
      return;
    }

    // ================== CASE 2: SBA301 VIEW ==================
    if (this.currentHomeFolder === 'sba301') {
      if (titleElem) titleElem.textContent = 'Môn SBA301 - Lập Trình Frontend ReactJS';
      if (subtitleElem) subtitleElem.textContent = 'Bộ câu hỏi trắc nghiệm toàn diện về ReactJS, Hooks, State & Routing';

      const sbaSub = SUBJECTS.find(s => s.id === 'sba301');
      if (sbaSub) {
        subjectsGrid.appendChild(this.createQuizCardElement(sbaSub));
      }
      return;
    }

    // ================== CASE 3: DBI202 VIEW ==================
    if (this.currentHomeFolder === 'dbi202') {
      // Sub-case 3A: Both Folders Overview
      if (this.currentDBISubfolder === 'all') {
        if (titleElem) titleElem.textContent = 'DBI202 - Chọn Thư Mục Luyện Thi';
        if (subtitleElem) subtitleElem.textContent = 'Chọn thư mục Đề FE (Trắc Nghiệm) hoặc Đề PE (Thực Hành SQL)';

        // Folder 1: FE Folder Hero Card
        const feFolderCard = document.createElement('div');
        feFolderCard.className = 'subject-card modern-card folder-hero-card';
        feFolderCard.innerHTML = `
          <div class="card-top-content">
            <div class="card-header-bar">
              <span class="card-code-tag">THƯ MỤC ĐỀ FE</span>
              <span class="card-qcount-tag">13 BỘ ĐỀ • 497 CÂU</span>
            </div>

            <div class="card-body-content">
              <h4 class="card-title">Đề Thi FE (Final Exam - Trắc Nghiệm)</h4>
              <div class="card-subtitle">12 Đề Trắc Nghiệm SP26, FA25 & Đề Tổng Hợp</div>
              <p class="card-desc">Toàn bộ câu hỏi trắc nghiệm ôn thi Final Exam DBI202 được gom theo từng mã đề thi thực tế (Đề 1 đến Đề 12) và bộ đề tổng hợp 497 câu không trùng lặp.</p>
              <div class="card-chips">
                <span class="card-chip">12 Mã Đề Thi FE</span>
                <span class="card-chip">Đề Tổng Hợp 497 Câu</span>
                <span class="card-chip">Chấm Tự Động</span>
              </div>
            </div>
          </div>

          <div class="card-bottom-content">
            <button class="btn btn-primary btn-enter-fe" style="width: 100%;">
              <span>Xem Danh Sách Đề FE ➔</span>
            </button>
          </div>
        `;
        feFolderCard.querySelector('.btn-enter-fe')?.addEventListener('click', () => {
          this.currentDBISubfolder = 'fe';
          this.renderHomeView();
        });
        subjectsGrid.appendChild(feFolderCard);

        // Folder 2: PE Folder Hero Card
        const peFolderCard = document.createElement('div');
        peFolderCard.className = 'subject-card modern-card folder-hero-card';
        peFolderCard.innerHTML = `
          <div class="card-top-content">
            <div class="card-header-bar">
              <span class="card-code-tag pe-tag">THƯ MỤC ĐỀ PE</span>
              <span class="card-qcount-tag pe-qtag">7 BỘ ĐỀ THỰC HÀNH</span>
            </div>

            <div class="card-body-content">
              <h4 class="card-title">Đề Thi PE (Practical Exam - Thực Hành SQL)</h4>
              <div class="card-subtitle pe-sub">Môi Trường Giả Lập Thi PE SQL 100% Client-side</div>
              <p class="card-desc">Luyện thi thực hành SQL chuẩn FPT với 7 bộ đề thi chính thức, trình soạn thảo SQL, sơ đồ quan hệ ERD trực quan và bộ đối chiếu kết quả tự động.</p>
              <div class="card-chips">
                <span class="card-chip">7 Bộ Đề PE SQL</span>
                <span class="card-chip">Sơ Đồ ERD Trực Quan</span>
                <span class="card-chip">Chấm Output Tự Động</span>
              </div>
            </div>
          </div>

          <div class="card-bottom-content">
            <button class="btn btn-primary btn-enter-pe" style="width: 100%;">
              <span>Xem Danh Sách Đề PE ➔</span>
            </button>
          </div>
        `;
        peFolderCard.querySelector('.btn-enter-pe')?.addEventListener('click', () => {
          this.currentDBISubfolder = 'pe';
          this.renderHomeView();
        });
        subjectsGrid.appendChild(peFolderCard);
        return;
      }

      // Sub-case 3B: FE Exams List
      if (this.currentDBISubfolder === 'fe') {
        if (titleElem) titleElem.textContent = 'DBI202 - Danh Sách Đề FE (Trắc Nghiệm)';
        if (subtitleElem) subtitleElem.textContent = '12 Đề thi trắc nghiệm các kỳ SP26, FA25 & Bộ đề tổng hợp 497 câu';

        const dbiSubjects = SUBJECTS.filter(s => s.id.startsWith('dbi202'));
        dbiSubjects.forEach(sub => {
          subjectsGrid.appendChild(this.createQuizCardElement(sub));
        });
        return;
      }

      // Sub-case 3C: PE Exams List
      if (this.currentDBISubfolder === 'pe') {
        if (titleElem) titleElem.textContent = 'DBI202 - Danh Sách Đề PE (Thực Hành SQL)';
        if (subtitleElem) subtitleElem.textContent = 'Phòng thi giả lập thực hành SQL 10 câu với CSDL chuẩn FPT';

        PE_EXAMS.forEach(peExam => {
          subjectsGrid.appendChild(this.createPECardElement(peExam));
        });
        return;
      }
    }

    // ================== CASE 4: HCM202 VIEW ==================
    if (this.currentHomeFolder === 'hcm202') {
      if (titleElem) titleElem.textContent = 'Môn HCM202 - Tư Tưởng Hồ Chí Minh';
      if (subtitleElem) subtitleElem.textContent = 'Bộ câu hỏi trắc nghiệm ôn thi môn Tư tưởng Hồ Chí Minh (HCM202)';

      const hcmSub = SUBJECTS.find(s => s.id === 'hcm202');
      if (hcmSub) {
        subjectsGrid.appendChild(this.createQuizCardElement(hcmSub));
      }
      return;
    }
  }

  private createDBIMasterCard(): HTMLElement {
    const dbiCard = document.createElement('div');
    dbiCard.className = 'subject-card modern-card dbi-master-card';
    dbiCard.innerHTML = `
      <div class="card-top-content">
        <div class="card-header-bar">
          <span class="card-code-tag">DBI202</span>
          <span class="card-qcount-tag">13 ĐỀ FE • 7 ĐỀ PE</span>
        </div>

        <div class="card-body-content">
          <h4 class="card-title">DBI202 - Hệ Quản Trị Cơ Sở Dữ Liệu</h4>
          <div class="card-subtitle">Database Systems • SQL Server & Relational Design</div>
          <p class="card-desc">Hệ thống đầy đủ tài liệu ôn thi môn DBI202 gồm 13 bộ đề trắc nghiệm Final Exam (FE) và 7 bộ đề thi thực hành SQL Server (PE).</p>
          <div class="card-chips">
            <span class="card-chip">13 Đề Trắc Nghiệm</span>
            <span class="card-chip">7 Đề Thực Hành SQL</span>
            <span class="card-chip">Chấm Điểm Tự Động</span>
          </div>
        </div>
      </div>

      <div class="card-bottom-content">
        <div style="display: flex; gap: 0.75rem;">
          <button class="btn btn-primary btn-open-dbi-fe" style="flex: 1;">
            <span>Vào Thư Mục Đề FE ➔</span>
          </button>
          <button class="btn btn-outline-light btn-open-dbi-pe" style="flex: 1;">
            <span>Vào Thư Mục Đề PE ➔</span>
          </button>
        </div>
      </div>
    `;

    dbiCard.querySelector('.btn-open-dbi-fe')?.addEventListener('click', () => {
      this.currentHomeFolder = 'dbi202';
      this.currentDBISubfolder = 'fe';
      this.renderHomeView();
    });

    dbiCard.querySelector('.btn-open-dbi-pe')?.addEventListener('click', () => {
      this.currentHomeFolder = 'dbi202';
      this.currentDBISubfolder = 'pe';
      this.renderHomeView();
    });

    return dbiCard;
  }

  private renderCategoryPills() {
    const container = document.getElementById('qizhub-category-pills');
    if (!container) return;

    const counts: Record<string, number> = { all: QIZHUB_SUBJECTS.length };
    QIZHUB_SUBJECTS.forEach(s => {
      const cat = s.category || 'cntt';
      counts[cat] = (counts[cat] || 0) + 1;
    });

    container.innerHTML = QIZHUB_CATEGORIES.map(cat => {
      const active = this.selectedCategory === cat.id ? 'active' : '';
      const count = counts[cat.id] || 0;
      return `
        <button class="cat-pill-btn ${active}" data-cat="${cat.id}">
          <span>${cat.icon} ${cat.label}</span>
          <span class="cat-pill-count">${count}</span>
        </button>
      `;
    }).join('');

    container.querySelectorAll('.cat-pill-btn').forEach(btn => {
      btn.addEventListener('click', (e) => {
        const cat = (e.currentTarget as HTMLElement).getAttribute('data-cat') || 'all';
        this.selectedCategory = cat;
        this.renderHomeView();
      });
    });
  }

  private getFilteredQizHubSubjects(): Subject[] {
    const q = this.searchQuery.toLowerCase();
    let list = QIZHUB_SUBJECTS.filter(sub => {
      if (this.selectedCategory !== 'all' && sub.category !== this.selectedCategory) {
        return false;
      }
      if (!q) return true;
      const haystack = `${sub.code} ${sub.title} ${sub.id} ${sub.subtitle}`.toLowerCase();
      return haystack.includes(q);
    });

    list = [...list].sort((a, b) => {
      if (this.sortBy === 'code_asc') {
        return a.code.localeCompare(b.code);
      }
      if (this.sortBy === 'title_asc') {
        return a.title.localeCompare(b.title, 'vi');
      }
      if (this.sortBy === 'progress') {
        const pa = this.getSubjectQuickStats(a).answered;
        const pb = this.getSubjectQuickStats(b).answered;
        if (pb !== pa) return pb - pa;
        return b.totalQuestions - a.totalQuestions;
      }
      return b.totalQuestions - a.totalQuestions || a.title.localeCompare(b.title, 'vi');
    });

    return list;
  }

  private renderEmptySearchState(): string {
    return `
      <div class="empty-search-state">
        <div class="empty-search-icon">🔎</div>
        <h3>Không tìm thấy môn học phù hợp</h3>
        <p>Thử tìm theo mã môn (VD: <strong>SWR302</strong>, <strong>PRF192</strong>, <strong>MLN131</strong>) hoặc chọn nhóm ngành "Tất cả".</p>
      </div>
    `;
  }

  private createQuizCardElement(sub: Subject): HTMLElement {
    const stats = this.getSubjectQuickStats(sub);
    const answeredCount = stats.answered;
    const correctCount = stats.correct;
    const wrongCount = stats.wrong;

    const pct = sub.totalQuestions > 0 
      ? Math.round((answeredCount / sub.totalQuestions) * 100) 
      : 0;

    const setCount = Math.max(1, Math.ceil(sub.totalQuestions / COMBO_SIZE));
    const hasCombos = sub.totalQuestions > COMBO_SIZE;
    const chipsHtml = sub.source === 'qizhub'
      ? `
        <div class="card-chips">
          ${hasCombos ? `<span class="card-chip">📝 ${setCount} combo (50 câu/combo)</span>` : ''}
          ${sub.chapterCount ? `<span class="card-chip">📖 ${sub.chapterCount} chủ đề</span>` : ''}
          <span class="card-chip">💡 Có lời giải</span>
        </div>
      `
      : hasCombos
        ? `
          <div class="card-chips">
            <span class="card-chip">📝 ${setCount} combo (50 câu/combo)</span>
            <span class="card-chip">📚 Hỗ trợ học trọn bộ</span>
          </div>
        `
        : '';

    const ctaText = hasCombos
      ? (answeredCount > 0 ? `Mở ${setCount} Combo & Tiếp Tục ➔` : `Chọn Combo Luyện (${setCount} combo) ➔`)
      : (answeredCount > 0 ? 'Tiếp Tục Luyện Thi ➔' : 'Bắt Đầu Luyện Thi ➔');

    const card = document.createElement('div');
    card.className = `subject-card modern-card subject-${sub.id}`;
    card.innerHTML = `
      <div class="card-top-content">
        <div class="card-header-bar">
          <span class="card-code-tag" style="color: ${sub.themeColor}; border-color: ${sub.themeColor}44; background: ${sub.themeColor}1a;">${escapeHtml(sub.icon)} ${escapeHtml(sub.code)}</span>
          <span class="card-qcount-tag">${sub.totalQuestions} CÂU HỎI</span>
        </div>

        <div class="card-body-content">
          <h4 class="card-title">${escapeHtml(sub.title)}</h4>
          <div class="card-subtitle">${escapeHtml(sub.subtitle)}</div>
          <p class="card-desc">${escapeHtml(sub.description)}</p>
          ${chipsHtml}
        </div>
      </div>

      <div class="card-bottom-content">
        <div class="subject-progress-box">
          <div class="progress-header">
            <span>Tiến độ hoàn thành</span>
            <span class="progress-pct">${answeredCount}/${sub.totalQuestions} (${pct}%)</span>
          </div>
          <div class="progress-track">
            <div class="progress-bar-fill" style="width: ${pct}%; background: ${sub.gradient};"></div>
          </div>
          <div class="progress-stats-row">
            <span class="progress-stat-correct">Đúng: ${correctCount}</span>
            <span class="progress-stat-wrong">Sai: ${wrongCount}</span>
            <span class="progress-stat-unanswered">Còn lại: ${Math.max(0, sub.totalQuestions - answeredCount)}</span>
          </div>
        </div>

        <button class="btn btn-primary btn-start-subject" data-subject-id="${escapeHtml(sub.id)}">
          <span>${ctaText}</span>
        </button>
      </div>
    `;

    card.querySelector('.btn-start-subject')?.addEventListener('click', () => {
      if (hasCombos) {
        window.location.hash = `#subject?id=${encodeURIComponent(sub.id)}`;
      } else {
        window.location.hash = `#quiz?subject=${encodeURIComponent(sub.id)}&subset=all`;
      }
    });

    return card;
  }

  private computeSubsetStats(sub: Subject, questionList: Question[], startIdFallback?: number, endIdFallback?: number): SubjectQuickStats {
    const state = this.subjectStates[sub.id] || this.loadSubjectState(sub.id);
    const forced = this.getForcedGradedSet(sub.id);

    if (questionList.length > 0) {
      let answered = 0;
      let correct = 0;
      let wrong = 0;
      questionList.forEach(q => {
        const uAns = state.userAnswers[q.id];
        if (isQuestionGraded(q, uAns, forced)) {
          answered++;
          if (isQuestionCorrect(q, uAns)) correct++;
          else wrong++;
        }
      });
      return { answered, correct, wrong };
    }

    // Before lazy JSON finishes loading, count answered IDs in [startId, endId]
    if (startIdFallback !== undefined && endIdFallback !== undefined) {
      let answered = 0;
      for (let id = startIdFallback; id <= endIdFallback; id++) {
        if (state.userAnswers[id] !== undefined) answered++;
      }
      return { answered, correct: 0, wrong: 0 };
    }

    return { answered: 0, correct: 0, wrong: 0 };
  }

  private renderSubjectComboHub(
    sub: Subject,
    subjectsGrid: HTMLElement,
    titleElem: HTMLElement | null,
    subtitleElem: HTMLElement | null
  ) {
    const total = sub.totalQuestions;
    const setCount = Math.ceil(total / COMBO_SIZE);
    const comboDistribution = Array.from({ length: setCount }, (_, i) => {
      const start = i * COMBO_SIZE + 1;
      const end = Math.min(total, (i + 1) * COMBO_SIZE);
      return end - start + 1;
    }).join(' + ');

    if (titleElem) titleElem.textContent = `${sub.icon} ${sub.code} — ${sub.title}`;
    if (subtitleElem) {
      subtitleElem.textContent = `Tổng ${total} câu hỏi • Chia sẵn thành ${setCount} combo theo thứ tự (${comboDistribution}) hoặc học trọn bộ 1 lượt.`;
    }

    // Build chapter groups if questions are loaded
    const chapterMap = new Map<string, Question[]>();
    if (sub.questions.length > 0) {
      for (const q of sub.questions) {
        if (q.chapter) {
          const arr = chapterMap.get(q.chapter) || [];
          arr.push(q);
          chapterMap.set(q.chapter, arr);
        }
      }
    }
    const chapters = Array.from(chapterMap.entries());
    const hasChapters = chapters.length > 1;
    if (!hasChapters && this.comboHubMode === 'chapters') {
      this.comboHubMode = 'sets';
    }

    // 1. Full-Bank Hero Card (spans full width)
    const fullStats = this.getSubjectQuickStats(sub);
    const fullPct = total > 0 ? Math.round((fullStats.answered / total) * 100) : 0;

    const heroCard = document.createElement('div');
    heroCard.className = 'subject-card modern-card combo-full-hero';
    heroCard.innerHTML = `
      <div class="combo-hero-main">
        <div class="combo-hero-info">
          <div class="card-header-bar" style="margin-bottom: 0.65rem;">
            <span class="card-code-tag" style="color: ${sub.themeColor}; border-color: ${sub.themeColor}55; background: ${sub.themeColor}1f;">📚 TOÀN BỘ NGÂN HÀNG</span>
            <span class="card-qcount-tag">${total} CÂU • 1 LƯỢT</span>
          </div>
          <h4 class="card-title">Học Toàn Bộ ${total} Câu Trong 1 Lượt</h4>
          <p class="card-desc" style="margin-bottom: 0.75rem; -webkit-line-clamp: 3;">${escapeHtml(sub.description)}</p>
          <div class="card-chips">
            <span class="card-chip">📝 ${setCount} combo 50 câu theo thứ tự</span>
            ${hasChapters ? `<span class="card-chip">📖 ${chapters.length} chủ đề / chương</span>` : ''}
            <span class="card-chip">🔄 Tiến độ đồng bộ tự động giữa các combo</span>
          </div>
        </div>
        <div class="combo-hero-side">
          <div class="subject-progress-box" style="margin-bottom: 0.9rem;">
            <div class="progress-header">
              <span>Tổng tiến độ môn</span>
              <span class="progress-pct">${fullStats.answered}/${total} (${fullPct}%)</span>
            </div>
            <div class="progress-track">
              <div class="progress-bar-fill" style="width: ${fullPct}%; background: ${sub.gradient};"></div>
            </div>
            <div class="progress-stats-row">
              <span class="progress-stat-correct">Đúng: ${fullStats.correct}</span>
              <span class="progress-stat-wrong">Sai: ${fullStats.wrong}</span>
              <span class="progress-stat-unanswered">Còn lại: ${Math.max(0, total - fullStats.answered)}</span>
            </div>
          </div>
          <button class="btn btn-primary btn-start-full-bank" style="width: 100%;">
            <span>${fullStats.answered > 0 ? `Tiếp Tục Học Toàn Bộ (${total} câu) ➔` : `Học Toàn Bộ ${total} Câu ➔`}</span>
          </button>
        </div>
      </div>
    `;
    heroCard.querySelector('.btn-start-full-bank')?.addEventListener('click', () => {
      window.location.hash = `#quiz?subject=${encodeURIComponent(sub.id)}&subset=all`;
    });
    subjectsGrid.appendChild(heroCard);

    // 2. Mode switcher bar (Combo 50 câu vs Theo chương)
    const switcherBar = document.createElement('div');
    switcherBar.className = 'combo-mode-bar';
    switcherBar.innerHTML = `
      <div class="combo-mode-tabs">
        <button class="combo-mode-btn ${this.comboHubMode === 'sets' ? 'active' : ''}" data-mode="sets">
          📝 Chia Theo Combo 50 Câu (${setCount} combo)
        </button>
        ${hasChapters ? `
          <button class="combo-mode-btn ${this.comboHubMode === 'chapters' ? 'active' : ''}" data-mode="chapters">
            📖 Chia Theo Chương / Chủ Đề (${chapters.length} chương)
          </button>
        ` : ''}
      </div>
      <span class="combo-mode-summary">Học lần lượt từng combo 50 câu cho dễ nhớ — làm xong combo nào tính tiến độ combo đó!</span>
    `;
    switcherBar.querySelectorAll('.combo-mode-btn').forEach(btn => {
      btn.addEventListener('click', (e) => {
        const mode = (e.currentTarget as HTMLElement).getAttribute('data-mode') as 'sets' | 'chapters';
        if (mode) {
          this.comboHubMode = mode;
          this.renderHomeView();
        }
      });
    });
    subjectsGrid.appendChild(switcherBar);

    // 3A. Render Sequential 50-Question Combo Cards
    if (this.comboHubMode === 'sets') {
      for (let i = 0; i < setCount; i++) {
        const start = i * COMBO_SIZE + 1;
        const end = Math.min(total, (i + 1) * COMBO_SIZE);
        const count = end - start + 1;
        const slice = sub.questions.length > 0 ? sub.questions.slice(i * COMBO_SIZE, (i + 1) * COMBO_SIZE) : [];
        const stats = this.computeSubsetStats(sub, slice, start, end);
        const pct = count > 0 ? Math.round((stats.answered / count) * 100) : 0;
        const isDone = stats.answered >= count && count > 0;
        const statusBadge = isDone
          ? `<span class="combo-status-badge done">✅ Đã xong</span>`
          : stats.answered > 0
            ? `<span class="combo-status-badge in-progress">🔥 Đang học</span>`
            : `<span class="combo-status-badge todo">Chưa học</span>`;

        const card = document.createElement('div');
        card.className = `subject-card modern-card combo-card ${isDone ? 'combo-done' : ''}`;
        card.innerHTML = `
          <div class="card-top-content">
            <div class="card-header-bar">
              <span class="card-code-tag" style="color: ${sub.themeColor}; border-color: ${sub.themeColor}44; background: ${sub.themeColor}1a;">COMBO ${i + 1} / ${setCount}</span>
              <div style="display:flex; align-items:center; gap:0.45rem;">
                ${statusBadge}
                <span class="card-qcount-tag">${count} CÂU</span>
              </div>
            </div>

            <div class="card-body-content">
              <h4 class="card-title">Combo ${i + 1}: Câu ${start} – ${end}</h4>
              <div class="card-subtitle">${escapeHtml(sub.code)} • Phần ${i + 1} theo đúng thứ tự ngân hàng</div>
            </div>
          </div>

          <div class="card-bottom-content">
            <div class="subject-progress-box" style="margin-bottom: 1rem;">
              <div class="progress-header">
                <span>Tiến độ Combo ${i + 1}</span>
                <span class="progress-pct">${stats.answered}/${count} (${pct}%)</span>
              </div>
              <div class="progress-track">
                <div class="progress-bar-fill" style="width: ${pct}%; background: ${sub.gradient};"></div>
              </div>
              <div class="progress-stats-row">
                <span class="progress-stat-correct">Đúng: ${stats.correct}</span>
                <span class="progress-stat-wrong">Sai: ${stats.wrong}</span>
                <span class="progress-stat-unanswered">Còn lại: ${Math.max(0, count - stats.answered)}</span>
              </div>
            </div>

            <button class="btn btn-primary btn-start-combo" style="width: 100%;">
              <span>${isDone ? `Ôn Lại Combo ${i + 1} ➔` : stats.answered > 0 ? `Tiếp Tục Combo ${i + 1} ➔` : `Học Combo ${i + 1} (${count} câu) ➔`}</span>
            </button>
          </div>
        `;
        card.querySelector('.btn-start-combo')?.addEventListener('click', () => {
          window.location.hash = `#quiz?subject=${encodeURIComponent(sub.id)}&subset=${encodeURIComponent(`set:${i}`)}`;
        });
        subjectsGrid.appendChild(card);
      }
      return;
    }

    // 3B. Render Chapter Cards
    chapters.forEach(([chapterName, qList], idx) => {
      const count = qList.length;
      const stats = this.computeSubsetStats(sub, qList);
      const pct = count > 0 ? Math.round((stats.answered / count) * 100) : 0;
      const isDone = stats.answered >= count && count > 0;

      const card = document.createElement('div');
      card.className = `subject-card modern-card combo-card ${isDone ? 'combo-done' : ''}`;
      card.innerHTML = `
        <div class="card-top-content">
          <div class="card-header-bar">
            <span class="card-code-tag" style="color: ${sub.themeColor}; border-color: ${sub.themeColor}44; background: ${sub.themeColor}1a;">CHƯƠNG ${idx + 1}</span>
            <span class="card-qcount-tag">${count} CÂU</span>
          </div>

          <div class="card-body-content">
            <h4 class="card-title">${escapeHtml(chapterName)}</h4>
            <div class="card-subtitle">${escapeHtml(sub.code)} • ${count} câu hỏi thuộc chủ đề này</div>
          </div>
        </div>

        <div class="card-bottom-content">
          <div class="subject-progress-box" style="margin-bottom: 1rem;">
            <div class="progress-header">
              <span>Tiến độ chủ đề</span>
              <span class="progress-pct">${stats.answered}/${count} (${pct}%)</span>
            </div>
            <div class="progress-track">
              <div class="progress-bar-fill" style="width: ${pct}%; background: ${sub.gradient};"></div>
            </div>
            <div class="progress-stats-row">
              <span class="progress-stat-correct">Đúng: ${stats.correct}</span>
              <span class="progress-stat-wrong">Sai: ${stats.wrong}</span>
              <span class="progress-stat-unanswered">Còn lại: ${Math.max(0, count - stats.answered)}</span>
            </div>
          </div>

          <button class="btn btn-primary btn-start-combo" style="width: 100%;">
            <span>${stats.answered > 0 ? 'Tiếp Tục Chủ Đề Này ➔' : `Học Chủ Đề Này (${count} câu) ➔`}</span>
          </button>
        </div>
      `;
      card.querySelector('.btn-start-combo')?.addEventListener('click', () => {
        window.location.hash = `#quiz?subject=${encodeURIComponent(sub.id)}&subset=${encodeURIComponent(`ch:${chapterName}`)}`;
      });
      subjectsGrid.appendChild(card);
    });
  }

  private createPECardElement(peExam: PEExam): HTMLElement {
    const card = document.createElement('div');
    card.className = `subject-card modern-card pe-card-home`;
    card.innerHTML = `
      <div class="card-top-content">
        <div class="card-header-bar">
          <span class="card-code-tag pe-tag">${peExam.code}</span>
          <span class="card-qcount-tag pe-qtag">10 CÂU THỰC HÀNH</span>
        </div>

        <div class="card-body-content">
          <h4 class="card-title">${peExam.title}</h4>
          <div class="card-subtitle pe-sub">${peExam.subtitle}</div>
          <p class="card-desc">${peExam.description}</p>
          <div class="card-chips">
            <span class="card-chip">SQL Server Engine</span>
            <span class="card-chip">Sơ đồ ERD</span>
            <span class="card-chip">Chấm điểm tự động</span>
          </div>
        </div>
      </div>

      <div class="card-bottom-content">
        <button class="btn btn-primary btn-start-pe" data-pe-id="${peExam.id}">
          <span>Vào Phòng Thi Thực Hành ➔</span>
        </button>
      </div>
    `;

    card.querySelector('.btn-start-pe')?.addEventListener('click', () => {
      window.location.hash = `#pe?exam=${peExam.id}`;
    });

    return card;
  }

  /* ==================== QUIZ VIEW LOGIC ==================== */
  private getCurrentState(): SubjectState {
    if (!this.activeSubject) throw new Error("No active subject");
    if (!this.subjectStates[this.activeSubject.id]) {
      this.subjectStates[this.activeSubject.id] = this.loadSubjectState(this.activeSubject.id);
    }
    return this.subjectStates[this.activeSubject.id];
  }

  private getSubsetQuestions(): Question[] {
    if (!this.activeSubject) return [];
    const state = this.getCurrentState();
    const subset = state.activeSubset || 'all';
    const all = this.activeSubject.questions;

    if (subset === 'all') return all;
    if (subset.startsWith('set:')) {
      const setIdx = parseInt(subset.slice(4), 10) || 0;
      return all.slice(setIdx * 50, (setIdx + 1) * 50);
    }
    if (subset.startsWith('ch:')) {
      const chName = subset.slice(3);
      return all.filter(q => q.chapter === chName);
    }
    return all;
  }

  private getActiveQuestions(): Question[] {
    if (!this.activeSubject) return [];
    const state = this.getCurrentState();
    const base = this.getSubsetQuestions();
    if (state.filterMode === 'wrong_only' && state.lastWrongQuestionIds.length > 0) {
      const filtered = base.filter(q => state.lastWrongQuestionIds.includes(q.id));
      return filtered.length > 0 ? filtered : this.activeSubject.questions.filter(q => state.lastWrongQuestionIds.includes(q.id));
    }
    return base;
  }

  private selectAnswerForCurrent(optionIndex: number) {
    const activeQuestions = this.getActiveQuestions();
    if (!activeQuestions || activeQuestions.length === 0) return;
    const currentQ = activeQuestions[this.getCurrentState().currentIndex];
    if (currentQ && optionIndex >= 0 && optionIndex < currentQ.options.length) {
      this.selectAnswer(currentQ.id, optionIndex);
    }
  }

  private getSubsetLabel(sub: Subject, subset: string): string {
    if (!subset || subset === 'all') {
      return `Toàn bộ ngân hàng (${sub.totalQuestions} câu)`;
    }
    if (subset.startsWith('set:')) {
      const setIdx = parseInt(subset.slice(4), 10) || 0;
      const start = setIdx * COMBO_SIZE + 1;
      const end = Math.min(sub.totalQuestions, (setIdx + 1) * COMBO_SIZE);
      return `Combo ${setIdx + 1} (Câu ${start} – ${end})`;
    }
    if (subset.startsWith('ch:')) {
      return subset.slice(3);
    }
    return `Toàn bộ (${sub.totalQuestions} câu)`;
  }

  private selectAnswer(questionId: number, optionIndex: number) {
    if (!this.activeSubject) return;
    const state = this.getCurrentState();
    const forced = this.getForcedGradedSet(this.activeSubject.id);
    const q = this.activeSubject.questions.find(item => item.id === questionId);
    if (!q) return;

    const isMultiChoice = Array.isArray(q.answer);

    if (isMultiChoice) {
      let currentSelection: number[] = [];
      const existing = state.userAnswers[questionId];
      if (Array.isArray(existing)) {
        currentSelection = [...existing];
      } else if (typeof existing === 'number') {
        currentSelection = [existing];
      }

      if (currentSelection.includes(optionIndex)) {
        currentSelection = currentSelection.filter(idx => idx !== optionIndex);
      } else {
        currentSelection.push(optionIndex);
        currentSelection.sort((a, b) => a - b);
      }

      // If user unselects below required count, allow re-selecting without spoiled feedback
      if (currentSelection.length < (q.answer as number[]).length) {
        forced.delete(questionId);
      }

      if (currentSelection.length > 0) {
        state.userAnswers[questionId] = currentSelection;
      } else {
        delete state.userAnswers[questionId];
        forced.delete(questionId);
      }
    } else {
      state.userAnswers[questionId] = optionIndex;
    }

    this.syncWrongTracking(q, state, forced);
    this.saveSubjectState(this.activeSubject.id);
    this.renderQuizView();
  }

  private checkMultiChoiceNow(questionId: number) {
    if (!this.activeSubject) return;
    const state = this.getCurrentState();
    const forced = this.getForcedGradedSet(this.activeSubject.id);
    const q = this.activeSubject.questions.find(item => item.id === questionId);
    if (!q || state.userAnswers[questionId] === undefined) return;

    forced.add(questionId);
    this.syncWrongTracking(q, state, forced);
    this.saveSubjectState(this.activeSubject.id);
    this.renderQuizView();
  }

  private syncWrongTracking(q: Question, state: SubjectState, forced: Set<number>) {
    const updatedUserAns = state.userAnswers[q.id];
    if (isQuestionGraded(q, updatedUserAns, forced)) {
      if (!isQuestionCorrect(q, updatedUserAns)) {
        if (!state.lastWrongQuestionIds.includes(q.id)) {
          state.lastWrongQuestionIds.push(q.id);
        }
      } else {
        state.lastWrongQuestionIds = state.lastWrongQuestionIds.filter(id => id !== q.id);
        if (state.pendingRetryQueue) {
          state.pendingRetryQueue = state.pendingRetryQueue.filter(id => id !== q.id);
        }
      }
    } else {
      state.lastWrongQuestionIds = state.lastWrongQuestionIds.filter(id => id !== q.id);
    }
  }

  private prevQuestion() {
    const state = this.getCurrentState();
    if (state.currentIndex > 0) {
      state.currentIndex--;
      if (this.activeSubject) this.saveSubjectState(this.activeSubject.id);
      this.renderQuizView();
    }
  }

  private nextQuestion() {
    const state = this.getCurrentState();
    const activeQuestions = this.getActiveQuestions();

    if (state.pendingRetryQueue && state.pendingRetryQueue.length > 0) {
      const nextWrongId = state.pendingRetryQueue.find(
        id => state.userAnswers[id] === undefined
      );

      if (nextWrongId !== undefined) {
        const nextIdx = activeQuestions.findIndex(q => q.id === nextWrongId);
        if (nextIdx !== -1 && nextIdx !== state.currentIndex) {
          state.currentIndex = nextIdx;
          if (this.activeSubject) this.saveSubjectState(this.activeSubject.id);
          this.renderQuizView();
          return;
        }
      }
    }

    if (state.currentIndex < activeQuestions.length - 1) {
      state.currentIndex++;
      if (this.activeSubject) this.saveSubjectState(this.activeSubject.id);
      this.renderQuizView();
    }
  }

  private jumpToQuestion(index: number) {
    const state = this.getCurrentState();
    const activeQuestions = this.getActiveQuestions();
    if (index >= 0 && index < activeQuestions.length) {
      state.currentIndex = index;
      if (this.activeSubject) this.saveSubjectState(this.activeSubject.id);
      this.renderQuizView();
    }
  }

  private resetAll() {
    if (!this.activeSubject) return;
    const state = this.getCurrentState();
    const forced = this.getForcedGradedSet(this.activeSubject.id);
    const isSubset = state.activeSubset && state.activeSubset !== 'all';
    const subsetLabel = this.getSubsetLabel(this.activeSubject, state.activeSubset);
    const confirmMsg = isSubset
      ? `Bạn có chắc chắn muốn xóa tiến độ của "${subsetLabel}" để làm lại từ đầu không? (Các combo khác vẫn được giữ nguyên)`
      : `Bạn có chắc chắn muốn xóa toàn bộ tiến độ làm bài môn ${this.activeSubject.code} và làm lại từ đầu không?`;

    const confirmReset = window.confirm(confirmMsg);
    if (confirmReset) {
      if (isSubset) {
        const subsetIds = new Set(this.getSubsetQuestions().map(q => q.id));
        subsetIds.forEach(id => {
          delete state.userAnswers[id];
          forced.delete(id);
        });
        state.lastWrongQuestionIds = state.lastWrongQuestionIds.filter(id => !subsetIds.has(id));
        state.pendingRetryQueue = state.pendingRetryQueue.filter(id => !subsetIds.has(id));
      } else {
        state.userAnswers = {};
        state.lastWrongQuestionIds = [];
        state.pendingRetryQueue = [];
        forced.clear();
      }
      state.currentIndex = 0;
      state.filterMode = 'all';
      this.saveSubjectState(this.activeSubject.id);
      this.renderQuizView();
    }
  }

  private retryWrong() {
    if (!this.activeSubject) return;
    const state = this.getCurrentState();
    const forced = this.getForcedGradedSet(this.activeSubject.id);
    const subsetIds = new Set(this.getSubsetQuestions().map(q => q.id));
    const wrongInScope = state.lastWrongQuestionIds.filter(id => subsetIds.has(id));
    if (wrongInScope.length === 0) return;

    state.filterMode = 'wrong_only';
    state.pendingRetryQueue = [...wrongInScope];

    wrongInScope.forEach(id => {
      delete state.userAnswers[id];
      forced.delete(id);
    });

    state.currentIndex = 0;
    this.saveSubjectState(this.activeSubject.id);
    this.renderQuizView();
  }

  private renderQuizView() {
    if (!this.activeSubject) return;
    const sub = this.activeSubject;
    const state = this.getCurrentState();
    const forced = this.getForcedGradedSet(sub.id);

    const backBtn = document.getElementById('btn-back-home');
    if (backBtn) {
      if (sub.totalQuestions > COMBO_SIZE) {
        backBtn.innerHTML = `<span class="icon">←</span> Danh Sách Combo`;
        backBtn.title = 'Quay lại danh sách Combo của môn';
      } else {
        backBtn.innerHTML = `<span class="icon">←</span> Trang Chủ`;
        backBtn.title = 'Quay lại danh sách môn học';
      }
    }

    const subsetQuestions = this.getSubsetQuestions();
    const subsetLabel = this.getSubsetLabel(sub, state.activeSubset);
    const isSubset = state.activeSubset && state.activeSubset !== 'all';

    const quizBadge = document.getElementById('quiz-subject-badge');
    const quizTitle = document.getElementById('quiz-subject-title');
    const quizSubtitle = document.getElementById('quiz-subject-subtitle');

    if (quizBadge) {
      quizBadge.textContent = `${sub.icon} ${sub.code}`;
      quizBadge.className = `logo-badge ${sub.badgeClass}`;
    }
    if (quizTitle) quizTitle.textContent = sub.title;
    if (quizSubtitle) {
      quizSubtitle.innerHTML = `<span>${escapeHtml(subsetLabel)}</span> • ${subsetQuestions.length} câu`;
    }

    const subsetSelect = document.getElementById('quiz-subset-select') as HTMLSelectElement | null;
    if (subsetSelect && subsetSelect.value !== state.activeSubset) {
      subsetSelect.value = state.activeSubset || 'all';
    }

    const activeQuestions = this.getActiveQuestions();
    
    if (state.currentIndex >= activeQuestions.length) {
      state.currentIndex = Math.max(0, activeQuestions.length - 1);
    }

    let answeredCount = 0;
    let correctCount = 0;
    let wrongCount = 0;
    const subsetIdSet = new Set(subsetQuestions.map(q => q.id));

    subsetQuestions.forEach(q => {
      const uAns = state.userAnswers[q.id];
      if (isQuestionGraded(q, uAns, forced)) {
        answeredCount++;
        if (isQuestionCorrect(q, uAns)) correctCount++;
        else wrongCount++;
      }
    });

    const progressText = document.getElementById('progress-text');
    if (progressText) {
      progressText.textContent = `${answeredCount} / ${subsetQuestions.length}`;
    }

    const modeBadge = document.getElementById('mode-badge');
    if (modeBadge) {
      modeBadge.textContent = `Đúng: ${correctCount} | Sai: ${wrongCount}`;
    }

    const resetBtn = document.getElementById('btn-reset-all');
    if (resetBtn) {
      resetBtn.innerHTML = isSubset
        ? `<span class="icon">🔄</span> Làm Lại Combo Này`
        : `<span class="icon">🔄</span> Làm Lại Toàn Bộ`;
    }

    const retryWrongBtn = document.getElementById('btn-retry-wrong') as HTMLButtonElement;
    if (retryWrongBtn) {
      const wrongCountInScope = state.lastWrongQuestionIds.filter(id => subsetIdSet.has(id)).length;
      retryWrongBtn.disabled = wrongCountInScope === 0;
      retryWrongBtn.innerHTML = `<span class="icon">🎯</span> Làm Lại Các Câu Sai (${wrongCountInScope})`;
    }

    const filterNotice = document.getElementById('filter-notice');
    const wrongCountText = document.getElementById('wrong-count-text');
    if (filterNotice && wrongCountText) {
      if (state.filterMode === 'wrong_only') {
        filterNotice.classList.remove('hidden');
        wrongCountText.textContent = activeQuestions.length.toString();
      } else {
        filterNotice.classList.add('hidden');
      }
    }

    this.renderQuestionGrid(activeQuestions);
    this.renderQuestionCard(activeQuestions);
    this.renderPaginationBar(activeQuestions);
  }

  private renderQuestionGrid(activeQuestions: Question[]) {
    const gridContainer = document.getElementById('question-grid');
    if (!gridContainer || !this.activeSubject) return;

    const state = this.getCurrentState();
    const forced = this.getForcedGradedSet(this.activeSubject.id);
    gridContainer.innerHTML = '';

    activeQuestions.forEach((q, index) => {
      const item = document.createElement('div');
      item.className = 'grid-item';
      item.textContent = q.id.toString();

      const userAnswer = state.userAnswers[q.id];
      if (isQuestionGraded(q, userAnswer, forced)) {
        if (isQuestionCorrect(q, userAnswer)) {
          item.classList.add('correct');
        } else {
          item.classList.add('wrong');
        }
      } else if (userAnswer !== undefined) {
        item.classList.add('in-progress');
      }

      if (index === state.currentIndex) {
        item.classList.add('active');
      }

      item.addEventListener('click', () => {
        this.jumpToQuestion(index);
      });

      gridContainer.appendChild(item);
    });

    const activeItem = gridContainer.querySelector('.grid-item.active') as HTMLElement;
    if (activeItem) {
      activeItem.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
    }
  }

  private renderQuestionCard(activeQuestions: Question[]) {
    const container = document.getElementById('questions-container');
    if (!container || activeQuestions.length === 0 || !this.activeSubject) return;

    const state = this.getCurrentState();
    const forced = this.getForcedGradedSet(this.activeSubject.id);
    const q = activeQuestions[state.currentIndex];
    if (!q) return;

    const userAnswer = state.userAnswers[q.id];
    const isMultiChoice = Array.isArray(q.answer);
    const isGraded = isQuestionGraded(q, userAnswer, forced);
    const isCorrect = isGraded && isQuestionCorrect(q, userAnswer);

    const userAnsArray: number[] = Array.isArray(userAnswer)
      ? userAnswer
      : userAnswer !== undefined ? [userAnswer] : [];

    const targetAnsArray: number[] = Array.isArray(q.answer)
      ? q.answer
      : [q.answer];

    let codeSnippetHtml = '';
    if (q.codeSnippet) {
      codeSnippetHtml = `<pre class="code-snippet-box"><code>${escapeHtml(q.codeSnippet)}</code></pre>`;
    }

    const chapterBadgeHtml = q.chapter
      ? `<span class="question-chapter-badge">📖 ${escapeHtml(q.chapter)}</span>`
      : '';

    const multiBadgeHtml = isMultiChoice 
      ? `<span class="multi-choice-badge">☑️ Chọn nhiều đáp án (${userAnsArray.length}/${targetAnsArray.length} đáp án)</span>`
      : ``;

    const optionsHtml = q.options.map((opt, idx) => {
      const letter = optionLetter(idx);
      let btnClass = 'option-btn';
      const isSelected = userAnsArray.includes(idx);
      const isTarget = targetAnsArray.includes(idx);

      if (isSelected) {
        btnClass += ' selected';
      }

      if (isGraded) {
        if (isTarget) {
          btnClass += ' correct';
        } else if (isSelected) {
          btnClass += ' wrong';
        }
      }

      const checkIndicator = isMultiChoice 
        ? `<span class="checkbox-box ${isSelected ? 'checked' : ''}">${isSelected ? '✓' : ''}</span>`
        : ``;

      return `
        <button class="${btnClass}" data-opt-idx="${idx}">
          <span class="option-indicator">${letter}</span>
          ${checkIndicator}
          <span class="option-text">${escapeHtml(opt)}</span>
        </button>
      `;
    }).join('');

    let multiActionHtml = '';
    if (isMultiChoice && !isGraded) {
      const remain = Math.max(0, targetAnsArray.length - userAnsArray.length);
      multiActionHtml = `
        <div class="multi-choice-action-bar">
          <span class="multi-action-hint">
            ${userAnsArray.length === 0
              ? `Câu này có <strong>${targetAnsArray.length} đáp án đúng</strong> — tích chọn đủ ${targetAnsArray.length} ý sẽ tự động chấm.`
              : `Đã chọn <strong>${userAnsArray.length}/${targetAnsArray.length}</strong> đáp án (chọn thêm ${remain} ý nữa sẽ tự động chấm, hoặc bấm kiểm tra ngay).`
            }
          </span>
          ${userAnsArray.length > 0 ? `<button id="btn-check-multi" class="btn btn-primary btn-sm">✅ Kiểm Tra Ngay</button>` : ''}
        </div>
      `;
    }

    let explanationHtml = '';
    if (isGraded) {
      const expStatusClass = isCorrect ? 'correct' : 'wrong';
      const expTitle = isCorrect ? '✅ Chính xác!' : '❌ Chưa chính xác!';
      
      const correctLetters = targetAnsArray.map(i => optionLetter(i)).join(', ');
      const defaultExp = isCorrect
        ? `Bạn đã chọn đúng phương án ${correctLetters}.`
        : `Đáp án đúng là ${correctLetters}.`;

      explanationHtml = `
        <div class="explanation-box ${expStatusClass}">
          <div class="explanation-header">
            <span>${expTitle}</span>
          </div>
          <p class="explanation-text">${escapeHtml(q.explanation || defaultExp)}</p>
        </div>
      `;
    }

    container.innerHTML = `
      <div class="card question-card">
        <div class="question-header">
          <div class="question-header-left">
            <span class="question-index">CÂU HỎI ${q.id} / ${this.activeSubject.totalQuestions}</span>
            ${chapterBadgeHtml}
          </div>
          ${multiBadgeHtml}
        </div>
        <h2 class="question-title">${escapeHtml(q.question)}</h2>
        ${codeSnippetHtml}
        <div class="options-grid">
          ${optionsHtml}
        </div>
        ${multiActionHtml}
        ${explanationHtml}
      </div>
    `;

    container.querySelectorAll('.option-btn').forEach(btn => {
      btn.addEventListener('click', (e) => {
        const target = (e.currentTarget as HTMLElement);
        const optIdx = parseInt(target.getAttribute('data-opt-idx') || '0', 10);
        this.selectAnswer(q.id, optIdx);
      });
    });

    document.getElementById('btn-check-multi')?.addEventListener('click', () => {
      this.checkMultiChoiceNow(q.id);
    });
  }

  private renderPaginationBar(activeQuestions: Question[]) {
    const state = this.getCurrentState();
    const prevBtn = document.getElementById('btn-prev') as HTMLButtonElement;
    const nextBtn = document.getElementById('btn-next') as HTMLButtonElement;
    const counterBadge = document.getElementById('question-counter-indicator');

    if (prevBtn) {
      prevBtn.disabled = state.currentIndex === 0;
    }

    // Remove stale next-combo button if present
    document.getElementById('btn-next-combo-inline')?.remove();

    const isLastInActive = state.currentIndex >= activeQuestions.length - 1;
    let hasNextCombo = false;
    let nextComboIdx = -1;
    if (
      this.activeSubject &&
      state.filterMode === 'all' &&
      state.activeSubset.startsWith('set:')
    ) {
      const currIdx = parseInt(state.activeSubset.slice(4), 10) || 0;
      const totalSets = Math.ceil(this.activeSubject.totalQuestions / COMBO_SIZE);
      if (currIdx + 1 < totalSets) {
        hasNextCombo = true;
        nextComboIdx = currIdx + 1;
      }
    }

    if (nextBtn) {
      if (isLastInActive && hasNextCombo && this.activeSubject) {
        nextBtn.classList.add('hidden');
        const nextComboBtn = document.createElement('button');
        nextComboBtn.id = 'btn-next-combo-inline';
        nextComboBtn.className = 'btn btn-primary btn-nav btn-next-combo';
        nextComboBtn.innerHTML = `Sang Combo ${nextComboIdx + 1} <span class="icon">➔</span>`;
        const subId = this.activeSubject.id;
        nextComboBtn.addEventListener('click', () => {
          window.location.hash = `#quiz?subject=${encodeURIComponent(subId)}&subset=${encodeURIComponent(`set:${nextComboIdx}`)}`;
        });
        nextBtn.parentElement?.appendChild(nextComboBtn);
      } else {
        nextBtn.classList.remove('hidden');
        nextBtn.disabled = isLastInActive;
      }
    }

    if (counterBadge) {
      counterBadge.textContent = `Câu ${state.currentIndex + 1} / ${activeQuestions.length}`;
    }
  }

  /* ==================== PE SIMULATOR LOGIC ==================== */
  private renderPEWorkbench() {
    if (!this.activePEExam) return;
    const pe = this.activePEExam;

    const examTitle = document.getElementById('pe-exam-title');
    const examSubtitle = document.getElementById('pe-exam-subtitle');
    if (examTitle) examTitle.textContent = pe.title;
    if (examSubtitle) examSubtitle.textContent = pe.subtitle;

    // View toggle listeners
    const btnErd = document.getElementById('btn-view-erd');
    const btnTables = document.getElementById('btn-view-tables');
    const erdContainer = document.getElementById('pe-erd-container');
    const treeContainer = document.getElementById('pe-schema-tree');

    btnErd?.addEventListener('click', () => {
      btnErd.classList.add('active');
      btnTables?.classList.remove('active');
      erdContainer?.classList.remove('hidden');
      treeContainer?.classList.add('hidden');
    });

    btnTables?.addEventListener('click', () => {
      btnTables.classList.add('active');
      btnErd?.classList.remove('active');
      treeContainer?.classList.remove('hidden');
      erdContainer?.classList.add('hidden');
    });

    this.renderPEQuestionTabs();
    this.renderPECurrentQuestion();
    this.renderPEERDDiagram();
    this.renderPESchemaInspector();
  }

  private getExamIndex(): number {
    if (!this.activePEExam) return 1;
    const match = this.activePEExam.id.match(/\d+/);
    return match ? parseInt(match[0], 10) : 1;
  }

  private renderPEQuestionTabs() {
    const tabsContainer = document.getElementById('pe-question-tabs');
    if (!tabsContainer || !this.activePEExam) return;

    tabsContainer.innerHTML = '';
    this.activePEExam.questions.forEach((q, idx) => {
      const tab = document.createElement('button');
      tab.className = `pe-qtab ${idx === this.currentPEQIndex ? 'active' : ''}`;
      tab.textContent = `Câu ${q.id}`;
      tab.addEventListener('click', () => {
        this.currentPEQIndex = idx;
        this.renderPEQuestionTabs();
        this.renderPECurrentQuestion();
        this.renderPEERDDiagram();
        this.renderPESchemaInspector();
      });
      tabsContainer.appendChild(tab);
    });
  }

  private renderPECurrentQuestion() {
    if (!this.activePEExam) return;
    const q = this.activePEExam.questions[this.currentPEQIndex];
    if (!q) return;

    const qTag = document.getElementById('pe-q-id');
    const qTitle = document.getElementById('pe-q-title');
    const qDesc = document.getElementById('pe-q-desc');
    const sqlInput = document.getElementById('pe-sql-input') as HTMLTextAreaElement;
    const btnHint = document.getElementById('btn-toggle-hint');

    if (qTag) qTag.textContent = `CÂU HỎI ${q.id} / ${this.activePEExam.questions.length}`;
    if (qTitle) qTitle.textContent = q.title;

    const examIdx = this.getExamIndex();
    const isQ1 = q.id === 1;

    if (qDesc) {
      if (isQ1) {
        qDesc.innerHTML = `
          <div class="q1-detailed-prompt">
            <p class="q1-main-text"><strong>Yêu cầu:</strong> Create a database, then write SQL statements that create, inside that database, all tables derived from the ERD shown in the following picture with appropriate attributes, primary keys, and foreign keys.</p>
            
            <div class="q1-notes-box" style="background: rgba(15, 23, 42, 0.7); border: 1px solid rgba(56, 189, 248, 0.25); border-radius: 8px; padding: 1rem; margin: 1rem 0; font-size: 0.88rem; line-height: 1.6; color: #cbd5e1;">
              <strong style="color: #38bdf8;">📌 Quy tắc thiết kế bảng (Rules):</strong>
              <ul style="margin: 0.5rem 0 0 1.25rem; list-style-type: disc;">
                <li>Keep the names of tables, relationships, attributes, and data types <strong>exactly as given in the ERD</strong>.</li>
                <li><strong>Underlined attributes</strong> are the primary key of each entity.</li>
                <li>Attributes that reference the primary key of another table must have the <strong>same names</strong> as the attributes of the primary key they reference.</li>
                <li>If a table represents a relationship, that table must have the <strong>same name as the relationship</strong> (e.g. <code>Loans</code>).</li>
                <li>Multi-valued attributes must be named by concatenating table and attribute name (e.g. <code>MembersPhone</code>).</li>
              </ul>
            </div>

            <!-- Inline Chen ERD Image for Question 1 -->
            <div class="q1-inline-erd" style="background: #ffffff; border: 1px solid rgba(255, 255, 255, 0.2); border-radius: 8px; padding: 1.25rem; text-align: center; margin: 1rem 0;">
              <div style="display: flex; justify-content: space-between; align-items: center; margin-bottom: 0.75rem;">
                <span style="color: #0f172a; font-weight: 800; font-size: 0.95rem;">🖼️ Sơ Đồ Chen ERD Mẫu (Question 1)</span>
                <a href="/erd/exam${examIdx}_q1_diagram.png" target="_blank" class="btn btn-outline" style="font-size: 0.8rem; padding: 0.3rem 0.7rem; color: #0284c7; border-color: #0284c7; background: transparent;">🔍 Xem Ảnh Gốc</a>
              </div>
              <img src="/erd/exam${examIdx}_q1_diagram.png" alt="Chen ERD Question 1" style="max-width: 100%; max-height: 420px; object-fit: contain;" />
            </div>
          </div>
        `;
      } else {
        qDesc.textContent = q.description;
      }
    }

    // Render Expected Sample Output Data Table
    const expectedContainer = document.getElementById('pe-expected-container');
    if (expectedContainer) {
      const expRes = peSimulator.getExpectedResult(q);
      if (expRes.success && expRes.columns.length > 0) {
        const headerHtml = expRes.columns.map(c => `<th>${c}</th>`).join('');
        const rowsHtml = expRes.values.map(row => `
          <tr>
            ${row.map(val => `<td>${val === null ? '<span class="null-val">NULL</span>' : val}</td>`).join('')}
          </tr>
        `).join('');

        expectedContainer.innerHTML = `
          <div class="pe-expected-box">
            <div class="expected-box-header">
              <span class="expected-title">📊 Bảng Kết Quả Mẫu Cần Đạt (Expected Sample Output)</span>
              <span class="expected-count">${expRes.values.length} hàng dữ liệu</span>
            </div>
            <div class="table-responsive">
              <table class="pe-result-table expected-result-table">
                <thead>
                  <tr>${headerHtml}</tr>
                </thead>
                <tbody>
                  ${rowsHtml}
                </tbody>
              </table>
            </div>
          </div>
        `;
      } else {
        expectedContainer.innerHTML = '';
      }
    }

    if (btnHint) {
      const isShowing = this.isHintShowingMap[q.id] || false;
      if (isShowing) {
        btnHint.innerHTML = '🙈 Ẩn Gợi Ý';
        btnHint.classList.add('active-hint');
      } else {
        btnHint.innerHTML = '💡 Gợi Ý Đáp Án';
        btnHint.classList.remove('active-hint');
      }
    }

    if (sqlInput) {
      if (!this.peUserCodeMap[q.id]) {
        this.peUserCodeMap[q.id] = q.initialCode || `-- Câu ${q.id}: Viết câu lệnh SQL của bạn tại đây\nSELECT `;
      }
      sqlInput.value = this.peUserCodeMap[q.id];

      sqlInput.oninput = () => {
        this.peUserCodeMap[q.id] = sqlInput.value;
        if (!this.isHintShowingMap[q.id]) {
          this.peUserDraftMap[q.id] = sqlInput.value;
        }
      };
    }

    // Reset results panel
    const gradeStatus = document.getElementById('pe-grade-status');
    if (gradeStatus) gradeStatus.classList.add('hidden');

    const outputContainer = document.getElementById('pe-output-container');
    if (outputContainer) {
      outputContainer.innerHTML = '<p class="pe-empty-text">Nhấn "▶️ Chạy Lệnh" hoặc "✅ Nộp Bài" để xem kết quả thực thi.</p>';
    }

    const execTime = document.getElementById('pe-exec-time');
    if (execTime) execTime.textContent = '0 rows • 0ms';
  }

  private togglePEHint() {
    if (!this.activePEExam) return;
    const q = this.activePEExam.questions[this.currentPEQIndex];
    const sqlInput = document.getElementById('pe-sql-input') as HTMLTextAreaElement;
    const btnHint = document.getElementById('btn-toggle-hint');
    if (!q || !sqlInput || !btnHint) return;

    const isShowing = this.isHintShowingMap[q.id] || false;

    if (!isShowing) {
      this.peUserDraftMap[q.id] = sqlInput.value;
      this.isHintShowingMap[q.id] = true;

      sqlInput.value = `-- 💡 GỢI Ý ĐÁP ÁN CÂU ${q.id}:\n${q.solutionSQL}`;
      btnHint.innerHTML = '🙈 Ẩn Gợi Ý';
      btnHint.classList.add('active-hint');
    } else {
      this.isHintShowingMap[q.id] = false;
      const restoredCode = this.peUserDraftMap[q.id] !== undefined 
        ? this.peUserDraftMap[q.id] 
        : (q.initialCode || `-- Câu ${q.id}: Viết câu lệnh SQL của bạn tại đây\nSELECT `);

      sqlInput.value = restoredCode;
      this.peUserCodeMap[q.id] = restoredCode;

      btnHint.innerHTML = '💡 Gợi Ý Đáp Án';
      btnHint.classList.remove('active-hint');
    }
  }

  private renderPEERDDiagram() {
    const erdContainer = document.getElementById('pe-erd-container');
    if (!erdContainer || !this.activePEExam) return;

    const examIdx = this.getExamIndex();
    const isQ1 = this.currentPEQIndex === 0;

    if (isQ1) {
      // Question 1 Chen ERD Diagram
      const q1ImgPath = `/erd/exam${examIdx}_q1_diagram.png`;
      erdContainer.innerHTML = `
        <div class="erd-diagram-wrapper">
          <div class="erd-diagram-header">
            <div>
              <span class="erd-title-badge">📋 SƠ ĐỒ CHEN ERD (CÂU 1 - THIẾT KẾ BẢNG ĐỘC LẬP)</span>
              <p class="erd-subtitle-text">Tạo bảng & khóa ngoại theo đúng lược đồ thực thể quan hệ Chen Notation của Câu 1.</p>
            </div>
            <button id="btn-zoom-erd" class="btn btn-outline-light btn-zoom">
              🔍 Phóng To Sơ Đồ
            </button>
          </div>
          <div class="erd-image-container" style="text-align: center; background: #fff; border-radius: 8px; padding: 1rem; margin-top: 0.75rem;">
            <img id="erd-active-img" src="${q1ImgPath}" alt="Question 1 Chen ERD Diagram" style="max-width: 100%; max-height: 480px; object-fit: contain;" />
          </div>
        </div>
      `;
    } else {
      // Questions 2-10 Main Database ERD Diagram
      if (this.activePEExam.erdDiagramHtml) {
        erdContainer.innerHTML = this.activePEExam.erdDiagramHtml;
      } else {
        const mainImgPath = `/erd/exam${examIdx}_main_diagram.png`;
        erdContainer.innerHTML = `
          <div class="erd-diagram-wrapper">
            <div class="erd-diagram-header">
              <div>
                <span class="erd-title-badge">🗄️ SƠ ĐỒ CSDL CHÍNH (CÂU 2 ĐẾN CÂU 10)</span>
                <p class="erd-subtitle-text">Lược đồ quan hệ các bảng của CSDL thực tế.</p>
              </div>
              <button id="btn-zoom-erd" class="btn btn-outline-light btn-zoom">
                🔍 Phóng To Sơ Đồ
              </button>
            </div>
            <div class="erd-image-container" style="text-align: center; background: #fff; border-radius: 8px; padding: 1rem; margin-top: 0.75rem;">
              <img id="erd-active-img" src="${mainImgPath}" alt="Main Database ERD Diagram" style="max-width: 100%; max-height: 480px; object-fit: contain;" />
            </div>
          </div>
        `;
      }
    }

    const btnZoom = erdContainer.querySelector('#btn-zoom-erd');
    const modal = document.getElementById('erd-modal');
    const modalBody = document.getElementById('erd-modal-body');
    const btnCloseModal = document.getElementById('btn-close-erd-modal');

    btnZoom?.addEventListener('click', () => {
      if (modal && modalBody) {
        if (isQ1) {
          modalBody.innerHTML = `
            <div style="text-align: center; background: #fff; padding: 1.5rem; border-radius: 8px;">
              <img src="/erd/exam${examIdx}_q1_diagram.png" alt="Question 1 Chen ERD" style="max-width: 100%; height: auto;" />
            </div>
          `;
        } else if (this.activePEExam?.erdDiagramHtml) {
          modalBody.innerHTML = this.activePEExam.erdDiagramHtml;
          const modalZoomBtn = modalBody.querySelector('#btn-zoom-erd');
          if (modalZoomBtn) (modalZoomBtn as HTMLElement).style.display = 'none';
        } else {
          modalBody.innerHTML = `
            <div style="text-align: center; background: #fff; padding: 1.5rem; border-radius: 8px;">
              <img src="/erd/exam${examIdx}_main_diagram.png" alt="Main Database ERD" style="max-width: 100%; height: auto;" />
            </div>
          `;
        }
        modal.classList.remove('hidden');
      }
    });

    btnCloseModal?.addEventListener('click', () => {
      modal?.classList.add('hidden');
    });

    modal?.addEventListener('click', (e) => {
      if (e.target === modal) {
        modal.classList.add('hidden');
      }
    });
  }

  private renderPESchemaInspector() {
    const treeContainer = document.getElementById('pe-schema-tree');
    if (!treeContainer || !this.activePEExam) return;

    const pe = this.activePEExam;
    const isQ1 = this.currentPEQIndex === 0;

    if (isQ1) {
      // Question 1 Schema Inspector
      treeContainer.innerHTML = `
        <div class="schema-q1-notice" style="background: rgba(56, 189, 248, 0.1); border: 1px solid rgba(56, 189, 248, 0.25); border-radius: 8px; padding: 1rem; margin-bottom: 1rem;">
          <h4 style="color: #38bdf8; font-size: 0.95rem; margin-bottom: 0.35rem;">📋 Bảng CSDL Cần Tạo Cho Câu 1</h4>
          <p style="font-size: 0.85rem; color: #94a3b8; line-height: 1.5;">Câu 1 yêu cầu bạn viết các câu lệnh <code>CREATE TABLE</code> để tạo các thực thể và mối quan hệ (Primary Key, Foreign Key) theo sơ đồ Chen ERD bên tab <strong>Sơ Đồ ERD</strong>.</p>
        </div>
      `;
      return;
    }

    if (pe.schemaDetails && pe.schemaDetails.length > 0) {
      treeContainer.innerHTML = pe.schemaDetails.map(tbl => `
        <div class="schema-table-card">
          <div class="schema-table-header">
            <span class="table-icon">📋</span>
            <span class="table-name-title">${tbl.tableName}</span>
            <span class="table-col-count">${tbl.columns.length} cột</span>
          </div>
          ${tbl.description ? `<div class="table-desc-text">${tbl.description}</div>` : ''}
          <div class="schema-col-list">
            ${tbl.columns.map(col => {
              let badgeHtml = '';
              if (col.isPk) {
                badgeHtml = '<span class="pk-badge">🔑 PK</span>';
              } else if (col.isFk) {
                badgeHtml = `<span class="fk-badge" title="Nối đến ${col.fkRef}">🔗 FK</span>`;
              } else {
                badgeHtml = '<span class="col-dot">•</span>';
              }

              return `
                <div class="schema-col-row">
                  <div class="col-left">
                    ${badgeHtml}
                    <span class="col-name ${col.isPk ? 'is-pk' : col.isFk ? 'is-fk' : ''}">${col.name}</span>
                  </div>
                  <div class="col-right">
                    <span class="col-type-pill">${col.type}</span>
                  </div>
                </div>
              `;
            }).join('')}
          </div>
        </div>
      `).join('');
    } else {
      const schema = peSimulator.getSchemaOverview();
      if (schema.length === 0) {
        treeContainer.innerHTML = '<p class="pe-empty-text">Đang tải cấu trúc CSDL...</p>';
        return;
      }

      treeContainer.innerHTML = schema.map(tbl => `
        <div class="schema-table-card">
          <div class="schema-table-header">
            <span class="table-icon">📋</span>
            <span class="table-name-title">${tbl.tableName}</span>
            <span class="table-col-count">${tbl.columns.length} cột</span>
          </div>
          <div class="schema-col-list">
            ${tbl.columns.map(col => `
              <div class="schema-col-row">
                <span class="col-dot">•</span>
                <span class="col-name">${col}</span>
              </div>
            `).join('')}
          </div>
        </div>
      `).join('');
    }
  }

  private runCurrentSQL() {
    const sqlInput = document.getElementById('pe-sql-input') as HTMLTextAreaElement;
    if (!sqlInput || !sqlInput.value.trim()) return;

    const sql = sqlInput.value.trim();
    const result = peSimulator.executeSQL(sql);

    this.renderPEExecutionOutput(result);
  }

  private submitCurrentPE() {
    if (!this.activePEExam) return;
    const q = this.activePEExam.questions[this.currentPEQIndex];
    const sqlInput = document.getElementById('pe-sql-input') as HTMLTextAreaElement;
    if (!q || !sqlInput) return;

    const userSQL = sqlInput.value.trim();
    const gradeRes = peSimulator.gradeQuestion(q, userSQL);

    const gradeStatus = document.getElementById('pe-grade-status');
    if (gradeStatus) {
      gradeStatus.classList.remove('hidden');
      gradeStatus.className = `pe-grade-status ${gradeRes.passed ? 'passed' : 'failed'}`;
      gradeStatus.innerHTML = `
        <div class="grade-badge-title">${gradeRes.passed ? '🏆 PASSED (ĐÃ ĐẠT)' : '❌ FAILED (CHƯA ĐẠT)'}</div>
        <div class="grade-badge-desc">${gradeRes.message}</div>
      `;
    }

    if (gradeRes.userResult) {
      this.renderPEExecutionOutput(gradeRes.userResult);
    }
  }

  private renderPEExecutionOutput(result: any) {
    const outputContainer = document.getElementById('pe-output-container');
    const execTime = document.getElementById('pe-exec-time');
    if (!outputContainer) return;

    if (execTime) {
      execTime.textContent = `${result.values ? result.values.length : 0} rows • ${result.timeMs || 0}ms`;
    }

    if (!result.success) {
      outputContainer.innerHTML = `
        <div class="sql-error-box">
          <strong>Lỗi thực thi SQL:</strong>
          <pre>${result.error}</pre>
        </div>
      `;
      return;
    }

    if (!result.columns || result.columns.length === 0) {
      outputContainer.innerHTML = `
        <div class="sql-success-box">
          <p>✅ Thực thi lệnh SQL thành công! (Dữ liệu đã được cập nhật)</p>
        </div>
      `;
      return;
    }

    const headerHtml = result.columns.map((c: string) => `<th>${c}</th>`).join('');
    const rowsHtml = result.values.map((row: any[]) => `
      <tr>
        ${row.map(val => `<td>${val === null ? '<span class="null-val">NULL</span>' : val}</td>`).join('')}
      </tr>
    `).join('');

    outputContainer.innerHTML = `
      <div class="table-responsive">
        <table class="pe-result-table">
          <thead>
            <tr>${headerHtml}</tr>
          </thead>
          <tbody>
            ${rowsHtml}
          </tbody>
        </table>
      </div>
    `;
  }
}

document.addEventListener('DOMContentLoaded', () => {
  new AppRouter();
});
