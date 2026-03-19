/**
 * Klondike Solitaire — game spec using @engine SDK.
 *
 * 7 tableau piles, 4 foundation piles (one per suit), stock pile, waste pile.
 * Standard Klondike rules: alternate colors descending on tableau,
 * same suit ascending on foundations. Cursor-based selection with AI mode
 * that prioritises foundation moves, then tableau moves, then stock draws.
 */

import { defineGame } from '@engine/core';
import { pickBestMove } from '@engine/ai';
import { consumeAction } from '@engine/input';
import {
  clearCanvas, drawRoundedRect, drawLabel, drawGameOver,
} from '@engine/render';
import { drawTouchOverlay } from '@engine/touch';
import {
  createDeck, shuffle, deal, isValidStack,
  drawCardFace, drawCardBack, suitSymbol,
} from '@engine/cards';

// ── Constants ───────────────────────────────────────────────────────

const CARD_W = 60;
const CARD_H = 84;
const GAP_X = 14;
const GAP_Y = 20;
const MARGIN = 16;
const CASCADE_OFFSET = 22;
const FACEDOWN_OFFSET = 12;

const TABLEAU_COUNT = 7;
const FOUNDATION_COUNT = 4;

const SUITS_ORDER = ['hearts', 'diamonds', 'clubs', 'spades'];
const RANKS = ['A', '2', '3', '4', '5', '6', '7', '8', '9', '10', 'J', 'Q', 'K'];

const CANVAS_W = MARGIN * 2 + TABLEAU_COUNT * (CARD_W + GAP_X) - GAP_X;
const CANVAS_H = 520;

const AI_DELAY = 500;

// ── Pile indices for cursor navigation ──────────────────────────────
// Layout: [stock, waste, f0, f1, f2, f3, t0, t1, t2, t3, t4, t5, t6]
const PILE_STOCK = 0;
const PILE_WASTE = 1;
const PILE_FOUND_START = 2;
const PILE_TAB_START = 6;
const PILE_COUNT = 13;

// Top row: stock(0), waste(1), gap, f0(2), f1(3), f2(4), f3(5)
// Bottom row: t0(6)..t6(12)

function pileX(pileIdx) {
  if (pileIdx === PILE_STOCK) return MARGIN;
  if (pileIdx === PILE_WASTE) return MARGIN + CARD_W + GAP_X;
  if (pileIdx >= PILE_FOUND_START && pileIdx < PILE_TAB_START) {
    const fi = pileIdx - PILE_FOUND_START;
    return MARGIN + (3 + fi) * (CARD_W + GAP_X);
  }
  const ti = pileIdx - PILE_TAB_START;
  return MARGIN + ti * (CARD_W + GAP_X);
}

function pileY(pileIdx) {
  if (pileIdx < PILE_TAB_START) return MARGIN;
  return MARGIN + CARD_H + GAP_Y + 10;
}

// ── Game Definition ─────────────────────────────────────────────────

const game = defineGame({
  display: {
    type: 'custom',
    width: 7,
    height: 5,
    cellSize: 60,
    canvasWidth: CANVAS_W,
    canvasHeight: CANVAS_H,
    offsetX: MARGIN,
    offsetY: MARGIN,
    background: '#1a572a',
  },
  input: {
    up:      { keys: ['ArrowUp', 'w'] },
    down:    { keys: ['ArrowDown', 's'] },
    left:    { keys: ['ArrowLeft', 'a'] },
    right:   { keys: ['ArrowRight', 'd'] },
    select:  { keys: [' ', 'Enter'] },
    restart: { keys: ['r', 'R'] },
  },
});

// ── Resources ───────────────────────────────────────────────────────

game.resource('state', {
  score: 0,
  gameOver: false,
  moveCount: 0,
  message: 'Arrow keys + Enter',
  won: false,
});

game.resource('board', {
  tableau: [[], [], [], [], [], [], []],
  foundations: [[], [], [], []],
  stock: [],
  waste: [],
  initialized: false,
});

game.resource('_cursor', {
  pile: 6,         // current pile index (start on first tableau)
  cardIdx: -1,     // -1 means top card / pile level
  holding: null,   // { cards: [], fromPile: number, fromIdx: number } | null
});

game.resource('_aiTimer', { elapsed: 0 });

// ── Helpers ─────────────────────────────────────────────────────────

function rankIndex(rank) {
  return RANKS.indexOf(rank);
}

function getPile(board, pileIdx) {
  if (pileIdx === PILE_STOCK) return board.stock;
  if (pileIdx === PILE_WASTE) return board.waste;
  if (pileIdx >= PILE_FOUND_START && pileIdx < PILE_TAB_START) {
    return board.foundations[pileIdx - PILE_FOUND_START];
  }
  return board.tableau[pileIdx - PILE_TAB_START];
}

function canPlaceOnFoundation(card, foundation) {
  if (foundation.length === 0) {
    return card.rank === 'A';
  }
  const top = foundation[foundation.length - 1];
  return isValidStack(card, top, 'same-suit-ascending');
}

function canPlaceOnTableau(card, tableau) {
  if (tableau.length === 0) {
    return card.rank === 'K';
  }
  const top = tableau[tableau.length - 1];
  if (!top.faceUp) return false;
  return isValidStack(card, top, 'alternate-color-descending');
}

function flipTopCard(pile) {
  if (pile.length > 0 && !pile[pile.length - 1].faceUp) {
    pile[pile.length - 1].faceUp = true;
  }
}

function checkWin(board) {
  return board.foundations.every(f => f.length === 13);
}

/** Get the face-up run starting at cardIdx in a tableau pile. */
function getFaceUpRun(pile, cardIdx) {
  if (cardIdx < 0 || cardIdx >= pile.length) return null;
  if (!pile[cardIdx].faceUp) return null;
  // Validate descending alternate-color sequence from cardIdx to end
  for (let i = cardIdx + 1; i < pile.length; i++) {
    if (!isValidStack(pile[i], pile[i - 1], 'alternate-color-descending')) {
      return null;
    }
  }
  return pile.slice(cardIdx);
}

// ── Board Init System ───────────────────────────────────────────────

game.system('boardInit', function boardInitSystem(world, _dt) {
  const board = world.getResource('board');
  if (board.initialized) return;
  board.initialized = true;

  const deck = shuffle(createDeck());

  // Deal tableau: pile i gets i+1 cards, top card face up
  for (let i = 0; i < TABLEAU_COUNT; i++) {
    board.tableau[i] = deal(deck, i + 1);
    board.tableau[i][board.tableau[i].length - 1].faceUp = true;
  }

  // Remaining cards go to stock
  board.stock = deck.map(c => { c.faceUp = false; return c; });

  // Reset other piles
  board.waste = [];
  board.foundations = [[], [], [], []];
});

// ── Player Input System ─────────────────────────────────────────────

game.system('playerInput', function playerInputSystem(world, _dt) {
  const gm = world.getResource('gameMode');
  if (!gm || gm.mode !== 'playerVsAi') return;

  const state = world.getResource('state');
  if (state.gameOver) return;

  const input = world.getResource('input');
  const cursor = world.getResource('_cursor');
  const board = world.getResource('board');

  // Restart
  if (consumeAction(input, 'restart')) {
    resetBoard(board, state, cursor);
    return;
  }

  // Navigation
  if (consumeAction(input, 'left')) {
    navigateCursor(cursor, 'left');
  }
  if (consumeAction(input, 'right')) {
    navigateCursor(cursor, 'right');
  }
  if (consumeAction(input, 'up')) {
    navigateCursor(cursor, 'up', board);
  }
  if (consumeAction(input, 'down')) {
    navigateCursor(cursor, 'down', board);
  }

  // Select / place
  if (consumeAction(input, 'select')) {
    handleSelect(cursor, board, state);
  }
});

function navigateCursor(cursor, dir, board) {
  const p = cursor.pile;

  if (dir === 'left') {
    if (p > 0) {
      if (p >= PILE_TAB_START) {
        cursor.pile = Math.max(PILE_TAB_START, p - 1);
      } else {
        cursor.pile = Math.max(0, p - 1);
      }
    }
    cursor.cardIdx = -1;
  } else if (dir === 'right') {
    if (p < PILE_COUNT - 1) {
      if (p < PILE_TAB_START) {
        cursor.pile = Math.min(PILE_TAB_START - 1, p + 1);
      } else {
        cursor.pile = Math.min(PILE_COUNT - 1, p + 1);
      }
    }
    cursor.cardIdx = -1;
  } else if (dir === 'up') {
    if (p >= PILE_TAB_START) {
      // Move up within tableau cascade or jump to top row
      if (board && cursor.cardIdx > 0) {
        const pile = getPile(board, p);
        // Find previous face-up card
        let ni = cursor.cardIdx - 1;
        while (ni >= 0 && !pile[ni].faceUp) ni--;
        if (ni >= 0) {
          cursor.cardIdx = ni;
        } else {
          // Jump to top row
          const ti = p - PILE_TAB_START;
          if (ti <= 1) cursor.pile = ti;
          else cursor.pile = PILE_FOUND_START + (ti - 3);
          if (cursor.pile < 0) cursor.pile = PILE_WASTE;
          if (cursor.pile > PILE_TAB_START - 1) cursor.pile = PILE_TAB_START - 1;
          cursor.cardIdx = -1;
        }
      } else {
        // Jump to top row
        const ti = p - PILE_TAB_START;
        if (ti === 0) cursor.pile = PILE_STOCK;
        else if (ti === 1) cursor.pile = PILE_WASTE;
        else if (ti >= 3 && ti <= 6) cursor.pile = PILE_FOUND_START + (ti - 3);
        else cursor.pile = PILE_WASTE;
        cursor.cardIdx = -1;
      }
    }
  } else if (dir === 'down') {
    if (p < PILE_TAB_START) {
      // Jump from top row to tableau
      if (p <= PILE_WASTE) cursor.pile = PILE_TAB_START + p;
      else cursor.pile = PILE_TAB_START + (p - PILE_FOUND_START) + 3;
      if (cursor.pile >= PILE_COUNT) cursor.pile = PILE_COUNT - 1;
      cursor.cardIdx = -1;
      // Set cardIdx to top face-up card
      if (board) {
        const pile = getPile(board, cursor.pile);
        cursor.cardIdx = pile.length > 0 ? pile.length - 1 : -1;
      }
    } else if (board) {
      // Move down within tableau cascade
      const pile = getPile(board, p);
      if (cursor.cardIdx < pile.length - 1 && cursor.cardIdx >= 0) {
        cursor.cardIdx = cursor.cardIdx + 1;
      } else if (cursor.cardIdx === -1 && pile.length > 0) {
        cursor.cardIdx = pile.length - 1;
      }
    }
  }
}

function handleSelect(cursor, board, state) {
  const pile = cursor.pile;

  // Drawing from stock
  if (pile === PILE_STOCK && !cursor.holding) {
    drawFromStock(board);
    state.message = 'Drew from stock';
    return;
  }

  if (!cursor.holding) {
    // Pick up card(s)
    pickUp(cursor, board, state);
  } else {
    // Place card(s)
    placeDown(cursor, board, state);
  }
}

function drawFromStock(board) {
  if (board.stock.length === 0) {
    // Recycle waste back to stock
    if (board.waste.length === 0) return;
    board.stock = board.waste.reverse().map(c => { c.faceUp = false; return c; });
    board.waste = [];
  } else {
    const card = board.stock.pop();
    card.faceUp = true;
    board.waste.push(card);
  }
}

function pickUp(cursor, board, state) {
  const pileIdx = cursor.pile;
  const pile = getPile(board, pileIdx);

  if (pileIdx === PILE_STOCK) return; // handled separately

  if (pile.length === 0) {
    state.message = 'Empty pile';
    return;
  }

  if (pileIdx === PILE_WASTE) {
    // Pick top card from waste
    const card = pile[pile.length - 1];
    cursor.holding = { cards: [card], fromPile: pileIdx, fromIdx: pile.length - 1 };
    state.message = `Holding ${card.rank}${suitSymbol(card.suit)}`;
    return;
  }

  if (pileIdx >= PILE_FOUND_START && pileIdx < PILE_TAB_START) {
    // Pick top card from foundation
    const card = pile[pile.length - 1];
    cursor.holding = { cards: [card], fromPile: pileIdx, fromIdx: pile.length - 1 };
    state.message = `Holding ${card.rank}${suitSymbol(card.suit)}`;
    return;
  }

  // Tableau: pick run from cardIdx
  let ci = cursor.cardIdx;
  if (ci < 0 || ci >= pile.length) ci = pile.length - 1;
  const run = getFaceUpRun(pile, ci);
  if (!run) {
    state.message = 'Cannot pick that card';
    return;
  }
  cursor.holding = { cards: run, fromPile: pileIdx, fromIdx: ci };
  const topCard = run[0];
  state.message = `Holding ${topCard.rank}${suitSymbol(topCard.suit)}` +
    (run.length > 1 ? ` +${run.length - 1}` : '');
}

function placeDown(cursor, board, state) {
  const target = cursor.pile;
  const holding = cursor.holding;
  const card = holding.cards[0];

  let placed = false;

  // Try foundation
  if (target >= PILE_FOUND_START && target < PILE_TAB_START && holding.cards.length === 1) {
    const fi = target - PILE_FOUND_START;
    if (canPlaceOnFoundation(card, board.foundations[fi])) {
      removeHeldCards(holding, board);
      board.foundations[fi].push(card);
      placed = true;
      state.score += 10;
    }
  }

  // Try tableau
  if (!placed && target >= PILE_TAB_START) {
    const ti = target - PILE_TAB_START;
    if (canPlaceOnTableau(card, board.tableau[ti])) {
      removeHeldCards(holding, board);
      for (const c of holding.cards) {
        board.tableau[ti].push(c);
      }
      placed = true;
    }
  }

  if (placed) {
    // Flip newly exposed top card on source pile
    const srcPile = getPile(board, holding.fromPile);
    flipTopCard(srcPile);
    cursor.holding = null;
    state.moveCount++;
    state.message = 'Placed!';

    if (checkWin(board)) {
      state.gameOver = true;
      state.won = true;
      state.message = 'You win!';
    }
  } else if (target === holding.fromPile) {
    // Cancel: put back
    cursor.holding = null;
    state.message = 'Cancelled';
  } else {
    state.message = 'Invalid move';
  }
}

function removeHeldCards(holding, board) {
  const pile = getPile(board, holding.fromPile);
  pile.splice(holding.fromIdx, holding.cards.length);
}

function resetBoard(board, state, cursor) {
  board.initialized = false;
  board.tableau = [[], [], [], [], [], [], []];
  board.foundations = [[], [], [], []];
  board.stock = [];
  board.waste = [];
  state.score = 0;
  state.gameOver = false;
  state.won = false;
  state.moveCount = 0;
  state.message = 'Arrow keys + Enter';
  cursor.pile = 6;
  cursor.cardIdx = -1;
  cursor.holding = null;
}

// ── AI System ───────────────────────────────────────────────────────

game.system('ai', function aiSystem(world, dt) {
  const gm = world.getResource('gameMode');
  if (gm && gm.mode === 'playerVsAi') return;

  const state = world.getResource('state');
  if (state.gameOver) return;

  const timer = world.getResource('_aiTimer');
  timer.elapsed += dt;
  if (timer.elapsed < AI_DELAY) return;
  timer.elapsed = 0;

  const board = world.getResource('board');

  // 1. Try to move cards to foundations
  if (tryFoundationMoves(board, state)) return;

  // 2. Try tableau-to-tableau moves
  if (tryTableauMoves(board, state)) return;

  // 3. Try waste-to-foundation or waste-to-tableau
  if (tryWasteMoves(board, state)) return;

  // 4. Draw from stock
  if (board.stock.length > 0 || board.waste.length > 0) {
    drawFromStock(board);
    state.moveCount++;
    state.message = 'AI: Drew from stock';
    return;
  }

  // No moves left
  state.gameOver = true;
  state.message = 'No more moves';
});

function tryFoundationMoves(board, state) {
  // Check waste pile
  if (board.waste.length > 0) {
    const card = board.waste[board.waste.length - 1];
    for (let fi = 0; fi < FOUNDATION_COUNT; fi++) {
      if (canPlaceOnFoundation(card, board.foundations[fi])) {
        board.waste.pop();
        board.foundations[fi].push(card);
        state.score += 10;
        state.moveCount++;
        state.message = `AI: ${card.rank}${suitSymbol(card.suit)} to foundation`;
        if (checkWin(board)) {
          state.gameOver = true;
          state.won = true;
          state.message = 'AI wins!';
        }
        return true;
      }
    }
  }

  // Check tableau piles
  for (let ti = 0; ti < TABLEAU_COUNT; ti++) {
    const pile = board.tableau[ti];
    if (pile.length === 0) continue;
    const card = pile[pile.length - 1];
    if (!card.faceUp) continue;
    for (let fi = 0; fi < FOUNDATION_COUNT; fi++) {
      if (canPlaceOnFoundation(card, board.foundations[fi])) {
        pile.pop();
        board.foundations[fi].push(card);
        flipTopCard(pile);
        state.score += 10;
        state.moveCount++;
        state.message = `AI: ${card.rank}${suitSymbol(card.suit)} to foundation`;
        if (checkWin(board)) {
          state.gameOver = true;
          state.won = true;
          state.message = 'AI wins!';
        }
        return true;
      }
    }
  }
  return false;
}

function tryTableauMoves(board, state) {
  const candidates = [];

  for (let si = 0; si < TABLEAU_COUNT; si++) {
    const srcPile = board.tableau[si];
    if (srcPile.length === 0) continue;

    // Find first face-up card
    let startIdx = 0;
    while (startIdx < srcPile.length && !srcPile[startIdx].faceUp) startIdx++;
    if (startIdx >= srcPile.length) continue;

    // Try each face-up run starting position
    for (let ci = startIdx; ci < srcPile.length; ci++) {
      const run = getFaceUpRun(srcPile, ci);
      if (!run) continue;
      const card = run[0];

      for (let di = 0; di < TABLEAU_COUNT; di++) {
        if (di === si) continue;
        if (canPlaceOnTableau(card, board.tableau[di])) {
          // Prioritise moves that expose face-down cards
          const exposesHidden = ci > 0 && !srcPile[ci - 1].faceUp;
          // Don't move a King from empty space to empty space (pointless)
          if (card.rank === 'K' && ci === 0 && board.tableau[di].length === 0) continue;
          const score = (exposesHidden ? 100 : 0) + run.length;
          candidates.push({ si, ci, di, run, score });
        }
      }
    }
  }

  if (candidates.length === 0) return false;

  const best = pickBestMove(candidates, m => m.score);
  const { si, ci, di, run } = best;

  board.tableau[si].splice(ci, run.length);
  for (const c of run) {
    board.tableau[di].push(c);
  }
  flipTopCard(board.tableau[si]);
  state.moveCount++;
  state.message = `AI: Moved ${run[0].rank}${suitSymbol(run[0].suit)} to column ${di + 1}`;
  return true;
}

function tryWasteMoves(board, state) {
  if (board.waste.length === 0) return false;
  const card = board.waste[board.waste.length - 1];

  for (let ti = 0; ti < TABLEAU_COUNT; ti++) {
    if (canPlaceOnTableau(card, board.tableau[ti])) {
      board.waste.pop();
      board.tableau[ti].push(card);
      state.moveCount++;
      state.message = `AI: ${card.rank}${suitSymbol(card.suit)} to column ${ti + 1}`;
      return true;
    }
  }
  return false;
}

// ── Render System ───────────────────────────────────────────────────

game.system('render', function renderSystem(world, _dt) {
  const renderer = world.getResource('renderer');
  if (!renderer) return;

  const { ctx } = renderer;
  const state = world.getResource('state');
  const board = world.getResource('board');
  const cursor = world.getResource('_cursor');
  const gm = world.getResource('gameMode');
  const isPlayer = gm && gm.mode === 'playerVsAi';

  clearCanvas(ctx, '#1a572a');

  // ── Title ──
  drawLabel(ctx, 'KLONDIKE SOLITAIRE', MARGIN, MARGIN - 4, {
    color: '#fff', fontSize: 16,
  });

  // ── Top row: Stock, Waste, Foundations ──
  const topY = MARGIN + 18;

  // Stock pile
  drawPileOutline(ctx, pileX(PILE_STOCK), topY, 'Stock');
  if (board.stock.length > 0) {
    drawCardBack(ctx, pileX(PILE_STOCK), topY, CARD_W, CARD_H);
    // Card count
    ctx.font = '10px monospace';
    ctx.fillStyle = '#fff';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'bottom';
    ctx.fillText(`${board.stock.length}`, pileX(PILE_STOCK) + CARD_W / 2, topY + CARD_H + 12);
  }

  // Waste pile
  drawPileOutline(ctx, pileX(PILE_WASTE), topY, 'Waste');
  if (board.waste.length > 0) {
    const topCard = board.waste[board.waste.length - 1];
    drawCardFace(ctx, pileX(PILE_WASTE), topY, CARD_W, CARD_H, topCard);
  }

  // Foundation piles
  for (let fi = 0; fi < FOUNDATION_COUNT; fi++) {
    const fx = pileX(PILE_FOUND_START + fi);
    const suit = SUITS_ORDER[fi];
    drawPileOutline(ctx, fx, topY, suitSymbol(suit));
    const fPile = board.foundations[fi];
    if (fPile.length > 0) {
      drawCardFace(ctx, fx, topY, CARD_W, CARD_H, fPile[fPile.length - 1]);
    }
  }

  // ── Tableau piles ──
  const tabY = topY + CARD_H + GAP_Y + 16;

  for (let ti = 0; ti < TABLEAU_COUNT; ti++) {
    const tx = pileX(PILE_TAB_START + ti);
    const pile = board.tableau[ti];

    drawPileOutline(ctx, tx, tabY, '');

    for (let ci = 0; ci < pile.length; ci++) {
      const card = pile[ci];
      const cy = tabY + ci * (card.faceUp ? CASCADE_OFFSET : FACEDOWN_OFFSET);

      if (card.faceUp) {
        // Dim cards that are being held
        const isHeld = cursor.holding &&
          cursor.holding.fromPile === PILE_TAB_START + ti &&
          ci >= cursor.holding.fromIdx;
        if (isHeld) {
          ctx.globalAlpha = 0.35;
        }
        drawCardFace(ctx, tx, cy, CARD_W, CARD_H, card);
        ctx.globalAlpha = 1.0;
      } else {
        drawCardBack(ctx, tx, cy, CARD_W, CARD_H);
      }
    }
  }

  // ── Cursor highlight (player mode only) ──
  if (isPlayer && !state.gameOver) {
    const cp = cursor.pile;
    let cx, cy;

    if (cp < PILE_TAB_START) {
      cx = pileX(cp);
      cy = topY;
    } else {
      cx = pileX(cp);
      const pile = getPile(board, cp);
      const ci = cursor.cardIdx >= 0 && cursor.cardIdx < pile.length
        ? cursor.cardIdx
        : Math.max(0, pile.length - 1);
      const card = pile[ci];
      const offset = card && card.faceUp ? CASCADE_OFFSET : FACEDOWN_OFFSET;
      cy = tabY + ci * offset;
    }

    drawRoundedRect(ctx, cx - 2, cy - 2, CARD_W + 4, CARD_H + 4, 6, 'transparent', {
      strokeColor: cursor.holding ? '#FFD700' : '#ffffff',
      strokeWidth: 3,
    });
  }

  // ── Held cards indicator ──
  if (cursor.holding) {
    const hCard = cursor.holding.cards[0];
    ctx.font = 'bold 12px monospace';
    ctx.fillStyle = '#FFD700';
    ctx.textAlign = 'left';
    ctx.textBaseline = 'top';
    const hText = `Holding: ${hCard.rank}${suitSymbol(hCard.suit)}` +
      (cursor.holding.cards.length > 1 ? ` +${cursor.holding.cards.length - 1}` : '');
    ctx.fillText(hText, MARGIN, CANVAS_H - 20);
  }

  // ── HUD ──
  ctx.textAlign = 'right';
  ctx.textBaseline = 'top';
  ctx.font = 'bold 14px monospace';
  ctx.fillStyle = '#FFD700';
  ctx.fillText(`Score: ${state.score}`, CANVAS_W - MARGIN, MARGIN);
  ctx.font = '12px monospace';
  ctx.fillStyle = '#ccc';
  ctx.fillText(`Moves: ${state.moveCount}`, CANVAS_W - MARGIN, MARGIN + 20);

  // Message
  ctx.textAlign = 'center';
  ctx.font = '11px monospace';
  ctx.fillStyle = '#aed581';
  ctx.fillText(state.message, CANVAS_W / 2, CANVAS_H - 20);

  // ── Game Over overlay ──
  if (state.gameOver) {
    const boardW = CANVAS_W - MARGIN * 2;
    const boardH = CANVAS_H - MARGIN * 2;
    drawGameOver(ctx, MARGIN, MARGIN, boardW, boardH, {
      title: state.won ? 'YOU WIN!' : 'NO MORE MOVES',
      titleColor: state.won ? '#FFD700' : '#FF6F00',
      subtitle: `Score: ${state.score} | Moves: ${state.moveCount} | Press R`,
    });
  }

  drawTouchOverlay(ctx, ctx.canvas.width, ctx.canvas.height);
});

// ── Render helpers ──────────────────────────────────────────────────

function drawPileOutline(ctx, x, y, label) {
  drawRoundedRect(ctx, x, y, CARD_W, CARD_H, 6, 'rgba(255,255,255,0.06)', {
    strokeColor: 'rgba(255,255,255,0.2)',
    strokeWidth: 1,
  });

  if (label) {
    ctx.font = '14px sans-serif';
    ctx.fillStyle = 'rgba(255,255,255,0.3)';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText(label, x + CARD_W / 2, y + CARD_H / 2);
  }
}

export default game;
