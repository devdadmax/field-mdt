/** Points both frames at this visitor's board, or at the board named in `?board=`. */
import { boardPath, chooseBoard } from '../board';
import { byId } from '../ui/dom';

const { board, own } = await chooseBoard();
byId<HTMLIFrameElement>('mdt-frame').src = boardPath('/', board, { unit: 'M12' });
byId<HTMLIFrameElement>('board-frame').src = boardPath('/dispatch', board);
if (!own) {
  byId('board-note').textContent =
    'This is a shared board: everyone with the link sees the same one. It starts over from the demo data after a day without use.';
}
