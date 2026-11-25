# Chess art

Piece sprites and the cover were generated with the internal `gpt-image-2.5` service.
Piece sprites are atlas-split, green-screened and baseline-normalized; the cover is only
scaled. Both load statically at runtime. Model and cover prompt are recorded in
`chess-art-request.json` (no endpoint or credential); full-resolution originals are kept
off-repo at `~/workspace/gamehub-image-output/aeroplane-20261124/`.

File names `{w,b}{p,n,b,r,q,k}.png` are the white/black pawn, knight, bishop, rook, queen
and king. `card-chess.png` is the 864×486 lobby cover, redone on 2026-11-24: same fresh
ice-blue / cream / soft-pink illustration style as the Nori-side art, but generalized with
**no Nori character** — a pastel chessboard scene only.
