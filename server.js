// A full-featured WebSocket server for Pixel Bomber multiplayer.
// To run: `node server.js`
const WebSocket = require('ws');

// Listen on all network interfaces (0.0.0.0), not just localhost.
const wss = new WebSocket.Server({ port: 8080, host: '0.0.0.0' });

// --- Game Constants (mirrored from client) ---
const TILE_SIZE = 32;
const MAP_COLS = 21;
const MAP_ROWS = 17;
const PLAYER_SPEED = 100;
const BOMB_TIMER = 2000;
const EXPLOSION_DURATION = 400;
const SUDDEN_DEATH_TIMER = 90000;
const SHRINK_INTERVAL = 1500;
const SHRINK_WARNING_DURATION = 1000;
const BOMB_KICK_SPEED = 200;
const BOMB_THROW_DURATION = 600;
const BOMB_THROW_DISTANCE = 6;
const PLAYER_INVINCIBILITY_DURATION = 1500;
const TILE = { GROUND: 0, WALL: 1, BRICK: 2, WATER: 3 };
const ITEM_TYPE = { BOMB_UP: 0, RANGE_UP: 1, SPEED_UP: 2, KICK: 3, GLOVE: 4 };
const MAPS = ['volcano', 'beach', 'jungle', 'moon', 'factory'];

const rooms = {};

console.log('WebSocket server is listening on port 8080');

// --- Game Object Classes ---

class Player {
    constructor(id, x, y) {
        this.id = id;
        this.x = x;
        this.y = y;
        this.width = TILE_SIZE - 6;
        this.height = TILE_SIZE - 6;
        this.lives = 1;
        this.maxBombs = 1;
        this.bombRange = 1;
        this.speed = PLAYER_SPEED;
        this.direction = 'down';
        this.isMoving = false;
        this.isInvincible = false;
        this.invincibilityTimer = 0;
        this.isScrambled = false;
        this.scrambleTimer = 0;
        this.canKick = false;
        this.canThrow = false;
        this.inputs = {};
    }

    update(deltaTime, room) {
        if (this.lives <= 0) {
            this.isMoving = false;
            return;
        }
        if (this.isInvincible) {
            this.invincibilityTimer -= deltaTime;
            if (this.invincibilityTimer <= 0) this.isInvincible = false;
        }
        if (this.isScrambled) {
            this.scrambleTimer -= deltaTime;
            if (this.scrambleTimer <= 0) this.isScrambled = false;
        }

        let moveX = 0,
            moveY = 0;
        if (this.inputs.up) moveY = -1;
        if (this.inputs.down) moveY = 1;
        if (this.inputs.left) moveX = -1;
        if (this.inputs.right) moveX = 1;

        if (this.isScrambled) {
            moveX *= -1;
            moveY *= -1;
        }

        this.isMoving = (moveX !== 0 || moveY !== 0);

        if (this.isMoving) {
            if (moveY < 0) this.direction = 'up';
            if (moveY > 0) this.direction = 'down';
            if (moveX < 0) this.direction = 'left';
            if (moveX > 0) this.direction = 'right';

            const moveAmount = this.speed * (deltaTime / 1000);

            let targetX = this.x + moveX * moveAmount;
            const newXBounds = { left: targetX, right: targetX + this.width, top: this.y, bottom: this.y + this.height };
            if (!isColliding(newXBounds, room, this)) {
                this.x = targetX;
            }

            let targetY = this.y + moveY * moveAmount;
            const newYBounds = { left: this.x, right: this.x + this.width, top: targetY, bottom: targetY + this.height };
            if (!isColliding(newYBounds, room, this)) {
                this.y = targetY;
            }
        }

        if (this.inputs.bomb) {
            this.placeBomb(room);
            this.inputs.bomb = false; // Consume input
        }

        // Logic for getting off bombs
        room.bombs.forEach(bomb => {
            if (bomb.passableFor.has(this.id)) {
                const pBounds = { left: this.x, right: this.x + this.width, top: this.y, bottom: this.y + this.height };
                const bombBounds = { left: bomb.x, right: bomb.x + TILE_SIZE, top: bomb.y, bottom: bomb.y + TILE_SIZE };
                if (!checkAABBCollision(pBounds, bombBounds)) {
                    bomb.passableFor.delete(this.id);
                }
            }
        });

        // Handle item pickup
        const pBounds = { left: this.x, right: this.x + this.width, top: this.y, bottom: this.y + this.height };
        room.items.slice().forEach(item => {
            if (item.immunityTimer > 0) return;
            const iBounds = { left: item.x, right: item.x + TILE_SIZE, top: item.y, bottom: item.y + TILE_SIZE };
            if (checkAABBCollision(pBounds, iBounds)) {
                item.applyEffect(this);
                room.items = room.items.filter(i => i.id !== item.id);
            }
        });
    }

    placeBomb(room) {
        const tileX = Math.floor((this.x + this.width / 2) / TILE_SIZE);
        const tileY = Math.floor((this.y + this.height / 2) / TILE_SIZE);
        
        // 1. If canThrow, try to throw an existing bomb.
        if (this.canThrow) {
            const bombToThrow = room.bombs.find(b => 
                b.ownerId === this.id && 
                b.tileX === tileX && 
                b.tileY === tileY && 
                !b.isMoving && 
                !b.isThrown
            );
            if (bombToThrow) {
                bombToThrow.throw(this.direction, room);
                return;
            }
        }
        
        // 2. Otherwise, place a new bomb.
        const bombsOnMap = room.bombs.filter(b => b.ownerId === this.id).length;
        if (bombsOnMap < this.maxBombs) {
            if (!room.bombs.some(b => b.tileX === tileX && b.tileY === tileY)) {
                const newBomb = new Bomb(tileX, tileY, this.bombRange, this.id, {});
                room.players.forEach(p => {
                    const pBounds = { left: p.x, right: p.x + p.width, top: p.y, bottom: p.y + p.height };
                    const bombBounds = { left: newBomb.x, right: newBomb.x + TILE_SIZE, top: newBomb.y, bottom: newBomb.y + TILE_SIZE };
                    if (checkAABBCollision(pBounds, bombBounds)) {
                        newBomb.passableFor.add(p.id);
                    }
                });
                room.bombs.push(newBomb);
            }
        }
    }

    takeDamage() {
        if (!this.isInvincible) {
            this.lives--;
            if (this.lives > 0) {
                this.isInvincible = true;
                this.invincibilityTimer = PLAYER_INVINCIBILITY_DURATION;
            }
        }
    }

    getState() {
        return {
            id: this.id,
            x: this.x, y: this.y,
            lives: this.lives,
            direction: this.direction,
            isMoving: this.isMoving,
            isInvincible: this.isInvincible,
            invincibilityTimer: this.invincibilityTimer,
            isScrambled: this.isScrambled,
            scrambleTimer: this.scrambleTimer,
            maxBombs: this.maxBombs,
            bombRange: this.bombRange,
            speed: this.speed,
            canKick: this.canKick,
            canThrow: this.canThrow
        };
    }
}

class Bomb {
    constructor(tileX, tileY, range, ownerId, options) {
        this.id = Date.now() + Math.random();
        this.tileX = tileX;
        this.tileY = tileY;
        this.x = tileX * TILE_SIZE;
        this.y = tileY * TILE_SIZE;
        this.range = range;
        this.ownerId = ownerId;
        this.timer = options.timer ?? BOMB_TIMER;
        this.visualType = options.visualType || 'bomb';
        this.isSquare = options.isSquare || false;
        this.squareSize = options.squareSize || 2;
        this.isMoving = false;
        this.dx = 0;
        this.dy = 0;
        this.passableFor = new Set();
        
        this.isThrown = false;
        this.throwStartTime = 0;
        this.throwDuration = 0;
        this.throwStartX = 0;
        this.throwStartY = 0;
        this.throwEndX = 0;
        this.throwEndY = 0;
    }

    kick(dx, dy) {
        if (this.isMoving || this.isThrown) return;
        this.isMoving = true;
        this.dx = dx;
        this.dy = dy;
        this.passableFor.clear();
    }

    throw(direction, room) {
        if (this.isThrown || this.isMoving) return;

        let dx = 0, dy = 0;
        if (direction === 'up') dy = -1;
        if (direction === 'down') dy = 1;
        if (direction === 'left') dx = -1;
        if (direction === 'right') dx = 1;
        if (dx === 0 && dy === 0) dy = 1;

        let endTileX = this.tileX;
        let endTileY = this.tileY;

        for (let i = 0; i < BOMB_THROW_DISTANCE; i++) {
            const nextX = endTileX + dx;
            const nextY = endTileY + dy;
            if (nextX <= 0 || nextX >= MAP_COLS - 1 || nextY <= 0 || nextY >= MAP_ROWS - 1) {
                break;
            }
            endTileX = nextX;
            endTileY = nextY;
        }

        this.isThrown = true;
        this.throwStartTime = Date.now();
        this.throwDuration = BOMB_THROW_DURATION;
        this.throwStartX = this.x;
        this.throwStartY = this.y;
        this.throwEndX = endTileX * TILE_SIZE;
        this.throwEndY = endTileY * TILE_SIZE;
        this.passableFor.clear();
    }


    update(deltaTime, room) {
        if (this.isThrown) {
            if (Date.now() > this.throwStartTime + this.throwDuration) {
                this.isThrown = false;
                this.tileX = Math.round(this.throwEndX / TILE_SIZE);
                this.tileY = Math.round(this.throwEndY / TILE_SIZE);
                this.x = this.tileX * TILE_SIZE;
                this.y = this.tileY * TILE_SIZE;
            }
            return;
        }

        if (this.isMoving) {
            const moveAmount = BOMB_KICK_SPEED * (deltaTime / 1000);
            const targetX = this.x + this.dx * moveAmount;
            const targetY = this.y + this.dy * moveAmount;
            const bounds = { left: targetX + 2, right: targetX + TILE_SIZE - 2, top: targetY + 2, bottom: targetY + TILE_SIZE - 2 };

            if (isColliding(bounds, room, this)) {
                this.isMoving = false;
                this.dx = 0;
                this.dy = 0;
                this.tileX = Math.round(this.x / TILE_SIZE);
                this.tileY = Math.round(this.y / TILE_SIZE);
                this.x = this.tileX * TILE_SIZE;
                this.y = this.tileY * TILE_SIZE;
            } else {
                this.x = targetX;
                this.y = targetY;
            }
        } else {
            this.x = this.tileX * TILE_SIZE;
            this.y = this.tileY * TILE_SIZE;
        }

        this.timer -= deltaTime;
        if (this.timer <= 0) {
            this.explode(room);
        }
    }

    explode(room) {
        room.bombs = room.bombs.filter(b => b.id !== this.id);

        const spawnItem = (x, y) => {
            if (Math.random() < 0.4) { // 40% chance to drop an item
                const dropTable = [
                    ITEM_TYPE.BOMB_UP, ITEM_TYPE.BOMB_UP,
                    ITEM_TYPE.RANGE_UP, ITEM_TYPE.RANGE_UP,
                    ITEM_TYPE.SPEED_UP, ITEM_TYPE.SPEED_UP,
                    ITEM_TYPE.KICK,
                    ITEM_TYPE.GLOVE
                ];
                const itemType = dropTable[Math.floor(Math.random() * dropTable.length)];
                room.items.push(new Item(x, y, itemType));
            }
        };

        const processTile = (x, y) => {
            if (x < 0 || x >= MAP_COLS || y < 0 || y >= MAP_ROWS) return 'stop';
            const tile = room.map[y][x];
            if (tile === TILE.WALL) return 'stop';

            room.explosions.push(new Explosion(x, y));

            const bombAtLoc = room.bombs.find(b => b.tileX === x && b.tileY === y);
            if (bombAtLoc) bombAtLoc.timer = 0;

            if (tile === TILE.BRICK) {
                room.map[y][x] = TILE.GROUND;
                spawnItem(x, y);
                return 'stop';
            }

            return 'continue';
        };

        if (this.isSquare) {
            for (let yOff = 0; yOff < this.squareSize; yOff++) {
                for (let xOff = 0; xOff < this.squareSize; xOff++) {
                    processTile(this.tileX + xOff, this.tileY + yOff);
                }
            }
        } else {
            processTile(this.tileX, this.tileY);
            const dirs = [[0, 1], [0, -1], [1, 0], [-1, 0]];
            for (const [dx, dy] of dirs) {
                for (let i = 1; i <= this.range; i++) {
                    if (processTile(this.tileX + dx * i, this.tileY + dy * i) === 'stop') {
                        break;
                    }
                }
            }
        }
    }

    getState() {
        return {
            id: this.id,
            tileX: this.tileX, tileY: this.tileY,
            x: this.x, y: this.y,
            range: this.range, ownerId: this.ownerId,
            visualType: this.visualType,
            isSquare: this.isSquare, squareSize: this.squareSize,
            isThrown: this.isThrown,
            throwStartTime: this.throwStartTime,
            throwDuration: this.throwDuration,
            throwStartX: this.throwStartX,
            throwStartY: this.throwStartY,
            throwEndX: this.throwEndX,
            throwEndY: this.throwEndY,
        };
    }
}

class Explosion {
    constructor(tileX, tileY) {
        this.id = Date.now() + Math.random();
        this.tileX = tileX;
        this.tileY = tileY;
        this.timer = EXPLOSION_DURATION;
        this.isNew = true;
    }

    update(deltaTime, room) {
        this.timer -= deltaTime;
        if (this.timer <= 0) {
            room.explosions = room.explosions.filter(e => e.id !== this.id);
            return;
        }

        const eBounds = { left: this.tileX * TILE_SIZE, right: (this.tileX + 1) * TILE_SIZE, top: this.tileY * TILE_SIZE, bottom: (this.tileY + 1) * TILE_SIZE };

        room.players.forEach(p => {
            const pBounds = { left: p.x, right: p.x + p.width, top: p.y, bottom: p.y + p.height };
            if (checkAABBCollision(pBounds, eBounds)) {
                p.takeDamage();
            }
        });
        
        // On its first update frame, an explosion can't destroy items.
        // This prevents an item being destroyed by the same explosion that created it.
        if (this.isNew) {
            this.isNew = false;
            return;
        }

        room.items.slice().forEach(item => {
            if (item.immunityTimer > 0) return;
            const iBounds = { left: item.x, right: item.x + TILE_SIZE, top: item.y, bottom: item.y + TILE_SIZE };
            if (checkAABBCollision(eBounds, iBounds)) {
                room.items = room.items.filter(i => i.id !== item.id);
            }
        });
    }

    getState() {
        return { id: this.id, tileX: this.tileX, tileY: this.tileY };
    }
}

class Item {
    constructor(tileX, tileY, type) {
        this.id = tileX * 100 + tileY;
        this.x = tileX * TILE_SIZE;
        this.y = tileY * TILE_SIZE;
        this.tileX = tileX;
        this.tileY = tileY;
        this.type = type;
        this.immunityTimer = EXPLOSION_DURATION;
    }

    update(deltaTime) {
        if (this.immunityTimer > 0) {
            this.immunityTimer -= deltaTime;
        }
    }

    applyEffect(player) {
        switch (this.type) {
            case ITEM_TYPE.BOMB_UP: player.maxBombs++; break;
            case ITEM_TYPE.RANGE_UP: player.bombRange++; break;
            case ITEM_TYPE.SPEED_UP: player.speed += 15; break;
            case ITEM_TYPE.KICK: player.canKick = true; break;
            case ITEM_TYPE.GLOVE: player.canThrow = true; break;
        }
    }
    getState() {
        return { id: this.id, tileX: this.tileX, tileY: this.tileY, type: this.type };
    }
}

class FlyingBarrel {
    constructor(startX, startY, endX, endY) { this.id=Date.now()+Math.random();this.startX=startX; this.startY=startY; this.endX=endX; this.endY=endY; this.duration=1000; this.timer=1000; }
    update(dt, room) { this.timer-=dt; if(this.timer<=0){ room.bombs.push(new Bomb(this.endX, this.endY, 0, null, {visualType:'barrel',isSquare:true,squareSize:2})); room.flyingBarrels=room.flyingBarrels.filter(b=>b!==this); } }
    getState() { return {id:this.id,startX:this.startX,startY:this.startY,endX:this.endX,endY:this.endY}; }
}

class FlyingMissile {
    constructor(startX, startY, endX, endY) { this.id=Date.now()+Math.random();this.startX=startX; this.startY=startY; this.endX=endX; this.endY=endY; this.duration=1200; this.timer=1200; }
    update(dt, room) { this.timer-=dt; if(this.timer<=0){ const bomb = new Bomb(this.endX-1, this.endY-1, 0, null, {isSquare:true,squareSize:3, timer: 1}); room.bombs.push(bomb); room.flyingMissiles=room.flyingMissiles.filter(m=>m!==this); } }
    getState() { return {id:this.id,startX:this.startX,startY:this.startY,endX:this.endX,endY:this.endY}; }
}


// --- Helper Functions ---
function checkAABBCollision(box1, box2) {
    return box1.left < box2.right && box1.right > box2.left && box1.top < box2.bottom && box1.bottom > box2.top;
}

function generateMap() {
    let newMap = Array(MAP_ROWS).fill(null).map(() => Array(MAP_COLS).fill(TILE.GROUND));
    for (let y = 1; y < MAP_ROWS - 1; y++) { for (let x = 1; x < MAP_COLS - 1; x++) { if (Math.random() > 0.25) newMap[y][x] = TILE.BRICK; } }
    for (let y = 0; y < MAP_ROWS; y++) { for (let x = 0; x < MAP_COLS; x++) { if (y === 0 || y === MAP_ROWS - 1 || x === 0 || x === MAP_COLS - 1 || (y % 2 === 0 && x % 2 === 0)) newMap[y][x] = TILE.WALL; } }
    const spawns = [{x: 1, y: 1}, {x: MAP_COLS - 2, y: 1}, {x: 1, y: MAP_ROWS - 2}, {x: MAP_COLS - 2, y: MAP_ROWS - 2}];
    spawns.forEach(s => { newMap[s.y][s.x] = TILE.GROUND; if (s.y === 1) newMap[s.y + 1][s.x] = TILE.GROUND; if (s.y === MAP_ROWS - 2) newMap[s.y - 1][s.x] = TILE.GROUND; if (s.x === 1) newMap[s.y][s.x + 1] = TILE.GROUND; if (s.x === MAP_COLS - 2) newMap[s.y][s.x - 1] = TILE.GROUND; });
    return newMap;
}

function isColliding(bounds, room, entity) {
    const checkTiles = [TILE.WALL, TILE.BRICK, TILE.WATER];
    const points = [{x: bounds.left, y: bounds.top}, {x: bounds.right, y: bounds.top}, {x: bounds.left, y: bounds.bottom}, {x: bounds.right, y: bounds.bottom}];
    for (const p of points) {
        const tileX = Math.floor(p.x / TILE_SIZE);
        const tileY = Math.floor(p.y / TILE_SIZE);
        if (tileX < 0 || tileX >= MAP_COLS || tileY < 0 || tileY >= MAP_ROWS) return true;
        if (checkTiles.includes(room.map[tileY][tileX])) return true;
        const bombAtLocation = room.bombs.find(b => b.tileX === tileX && b.tileY === tileY && !b.isThrown);
        if (bombAtLocation) {
             if (entity instanceof Player) {
                if(bombAtLocation.passableFor.has(entity.id)) continue;
                if (entity.canKick && !bombAtLocation.isMoving) {
                    const kickDirX = Math.sign( (entity.x + entity.width/2) - (bombAtLocation.x + TILE_SIZE/2) );
                    const kickDirY = Math.sign( (entity.y + entity.height/2) - (bombAtLocation.y + TILE_SIZE/2) );
                    
                    if (Math.abs(kickDirX) > Math.abs(kickDirY)) {
                         bombAtLocation.kick(kickDirX, 0);
                    } else {
                         bombAtLocation.kick(0, kickDirY);
                    }
                    return false;
                }
                return true;
            }
             if (entity instanceof Bomb && entity === bombAtLocation) continue;
            return true;
        }
    }
    return false;
}

// --- Main Game Loop ---
function gameLoop(roomName) {
    const room = rooms[roomName];
    if (!room || room.clients.length === 0) {
        if (room && room.intervalId) clearInterval(room.intervalId);
        delete rooms[roomName];
        console.log(`Closing empty room: ${roomName}`);
        return;
    }

    const now = Date.now();
    const deltaTime = now - room.lastUpdateTime;
    room.lastUpdateTime = now;

    // --- Updates ---
    room.players.forEach(p => p.update(deltaTime, room));
    room.bombs.forEach(b => b.update(deltaTime, room));
    room.items.forEach(i => i.update(deltaTime, room));
    // Explosions update after items so immunity timer works correctly
    room.explosions.slice().forEach(e => e.update(deltaTime, room));
    room.flyingBarrels.forEach(b => b.update(deltaTime, room));
    room.flyingMissiles.forEach(m => m.update(deltaTime, room));
    updateSuddenDeath(deltaTime, room);
    updateHazards(deltaTime, room);

    const alivePlayers = room.players.filter(p => p.lives > 0);
    if (alivePlayers.length <= 1 && room.players.length > 1 && room.state === 'playing') {
        const winnerId = alivePlayers[0] ? alivePlayers[0].id : null;
        room.clients.forEach(c => c.send(JSON.stringify({ type: 'winner', winnerId })));
        room.state = 'game_over';
        clearInterval(room.intervalId);
        room.intervalId = null;
        console.log(`Game over in room ${roomName}. Winner: ${winnerId}`);
        setTimeout(() => resetRoomForNewGame(roomName), 5000);
        return;
    }


    // --- State Transmission ---
    const gameState = {
        players: room.players.map(p => p.getState()),
        bombs: room.bombs.map(b => b.getState()),
        explosions: room.explosions.map(e => e.getState()),
        items: room.items.map(i => i.getState()),
        map: room.map,
        suddenDeath: { timer: room.suddenDeath.timer, state: room.suddenDeath.state, started: room.suddenDeath.started, showIconTimer: room.suddenDeath.showIconTimer },
        shrinkBounds: room.shrinkBounds, shrinkSide: room.shrinkSide,
        hazards: { helicopter: room.helicopterHazard, submarine: room.submarineHazard, gorilla: room.gorillaHazard, ufo: room.ufoHazard, claw: room.clawHazard },
        flyingBarrels: room.flyingBarrels.map(b => b.getState()),
        flyingMissiles: room.flyingMissiles.map(m => m.getState()),
    };
    
    room.clients.forEach(client => {
        if (client.readyState === WebSocket.OPEN) {
            client.send(JSON.stringify({ type: 'state', state: gameState }));
        }
    });
}

// --- WebSocket Connection Handling ---
wss.on('connection', ws => {
    ws.on('message', message => {
        try {
            const data = JSON.parse(message);
            switch (data.type) {
                case 'join': handleJoin(ws, data.room); break;
                case 'select_map': handleMapSelection(ws, data.map); break;
                case 'input': handleInput(ws, data.keys); break;
                case 'ping': break; // Ping is just for keep-alive
            }
        } catch (e) {
            console.error('Invalid message or failed to parse JSON:', message.toString(), e);
        }
    });
    ws.on('close', () => { handleDisconnect(ws); });
});

function handleJoin(ws, roomName) { ws.roomName = roomName; if (!rooms[roomName]) { rooms[roomName] = createNewRoom(roomName); console.log(`Room created: ${roomName}`); } const room = rooms[roomName]; if (room.players.length >= 4 || room.state !== 'waiting') { ws.send(JSON.stringify({ type: 'error', message: 'Room is full or game in progress.' })); ws.close(); return; } room.clients.push(ws); const playerIds = [1, 2, 3, 4]; const usedIds = room.players.map(p => p.id); const availableId = playerIds.find(id => !usedIds.includes(id)); if (!availableId) { ws.send(JSON.stringify({ type: 'error', message: 'Could not assign player ID.' })); ws.close(); return; } ws.playerId = availableId; const spawns = [{x:(1*TILE_SIZE)+3,y:(1*TILE_SIZE)+3}, {x:((MAP_COLS-2)*TILE_SIZE)+3,y:(1*TILE_SIZE)+3}, {x:(1*TILE_SIZE)+3,y:((MAP_ROWS-2)*TILE_SIZE)+3}, {x:((MAP_COLS-2)*TILE_SIZE)+3,y:((MAP_ROWS-2)*TILE_SIZE)+3}]; const spawnPos = spawns[availableId-1]; room.players.push(new Player(availableId, spawnPos.x, spawnPos.y)); ws.send(JSON.stringify({ type: 'welcome', playerId: ws.playerId })); console.log(`Player ${ws.playerId} joined room ${roomName}. Total players: ${room.players.length}`); if (room.players.length === 1) { ws.isHost = true; ws.send(JSON.stringify({ type: 'host', isHost: true })); } }
function handleMapSelection(ws, mapType) { const room = rooms[ws.roomName]; if (!room || !ws.isHost || room.state !== 'waiting') return; console.log(`Host of room ${ws.roomName} selected map ${mapType}`); room.mapType = mapType; room.map = generateMap(); startGame(room); }
function handleInput(ws, keys) { const room = rooms[ws.roomName]; if (!room) return; const player = room.players.find(p => p.id === ws.playerId); if (!player) return; player.inputs = { up: keys['KeyW'], down: keys['KeyS'], left: keys['KeyA'], right: keys['KeyD'], bomb: keys['Space'] }; }
function handleDisconnect(ws) { const roomName = ws.roomName; if (!roomName || !rooms[roomName]) return; const room = rooms[roomName]; console.log(`Player ${ws.playerId} disconnected from room ${roomName}`); room.clients = room.clients.filter(client => client !== ws); room.players = room.players.filter(p => p.id !== ws.playerId); if (room.clients.length === 0) { if (room.intervalId) clearInterval(room.intervalId); delete rooms[roomName]; console.log(`Room closed: ${roomName}`); } else { if(ws.isHost) { const newHost = room.clients[0]; if(newHost) { newHost.isHost = true; newHost.send(JSON.stringify({ type: 'host', isHost: true })); console.log(`New host for ${roomName} is Player ${newHost.playerId}`); } } room.clients.forEach(c => c.send(JSON.stringify({ type: 'disconnect', playerId: ws.playerId }))); } }

function createNewRoom(roomName) { return { roomName, clients: [], players: [], bombs: [], explosions: [], items: [], flyingBarrels: [], flyingMissiles: [], map: [], mapType: '', state: 'waiting', lastUpdateTime: 0, intervalId: null, suddenDeath: {}, shrinkBounds: {}, shrinkSide: 0, helicopterHazard:{}, submarineHazard:{}, gorillaHazard:{}, ufoHazard:{}, clawHazard:{} }; }
function startGame(room) { room.state = 'playing'; room.lastUpdateTime = Date.now(); room.clients.forEach(c => { c.send(JSON.stringify({ type: 'map', map: { data: room.map, cols: MAP_COLS, rows: MAP_ROWS, biome: room.mapType } })); c.send(JSON.stringify({ type: 'start' })); }); room.suddenDeath = { timer: SUDDEN_DEATH_TIMER, state: 'idle', shrinkTimer: SHRINK_INTERVAL, warningTimer: 0, started: false, showIconTimer: 0 }; room.shrinkBounds = { top: 0, bottom: MAP_ROWS - 1, left: 0, right: MAP_COLS - 1 }; room.shrinkSide = 0; room.helicopterHazard = { enabled: room.mapType === 'volcano', active: false, isVertical: false, line: 0, progress: 0, travelDuration: 2500, travelTimer: 0, warningDuration: 1500, warningTimer: 0, nextAttackTimer: 10000 + Math.random() * 4000, dropPoints: [] }; room.submarineHazard = { enabled: room.mapType === 'beach', state: 'inactive', timer: 0, holeX: 0, holeY: 0, nextAttackTimer: 12000 + Math.random() * 5000, targetX: 0, targetY: 0, targetAnimProgress: 0, originalTiles: [] }; room.gorillaHazard = { enabled: room.mapType === 'jungle', state: 'inactive', timer: 0, nextAttackTimer: 12000 + Math.random() * 5000, position: 0, targets: [] }; room.ufoHazard = { enabled: room.mapType === 'moon', state: 'inactive', timer: 0, nextAttackTimer: 13000 + Math.random() * 6000, targetX: 0, targetY: 0 }; room.clawHazard = { enabled: room.mapType === 'factory', state: 'inactive', timer: 0, nextAttackTimer: 10000 + Math.random() * 5000, targetBombId: null, destTileX: 0, destTileY: 0, progress: 0 }; room.intervalId = setInterval(() => gameLoop(room.roomName), 1000 / 60); }
function resetRoomForNewGame(roomName) { const room = rooms[roomName]; if (!room) return; Object.assign(room, { ...createNewRoom(roomName), clients: room.clients, players: [], state: 'waiting' }); room.clients.forEach(c => { c.isHost = false; const playerIds=[1,2,3,4]; const usedIds=room.players.map(p=>p.id); const availableId=playerIds.find(id=>!usedIds.includes(id)); if(availableId){ c.playerId=availableId; const spawns = [{x:(1*TILE_SIZE)+3,y:(1*TILE_SIZE)+3}, {x:((MAP_COLS-2)*TILE_SIZE)+3,y:(1*TILE_SIZE)+3}, {x:(1*TILE_SIZE)+3,y:((MAP_ROWS-2)*TILE_SIZE)+3}, {x:((MAP_COLS-2)*TILE_SIZE)+3,y:((MAP_ROWS-2)*TILE_SIZE)+3}]; room.players.push(new Player(availableId, spawns[availableId-1].x, spawns[availableId-1].y)); c.send(JSON.stringify({ type: 'welcome', playerId: c.playerId })); } }); if (room.clients.length > 0) { const newHost = room.clients[0]; newHost.isHost = true; newHost.send(JSON.stringify({ type: 'host', isHost: true })); } room.clients.forEach(c => c.send(JSON.stringify({ type: 'reset_lobby' }))); console.log(`Room ${roomName} reset for new game.`); }

function updateSuddenDeath(dt, room) { if(room.suddenDeath.timer>0){room.suddenDeath.timer-=dt;if(room.suddenDeath.timer<=0){room.suddenDeath.started=true;room.suddenDeath.showIconTimer=2000;}return;} if(room.suddenDeath.showIconTimer>0)room.suddenDeath.showIconTimer-=dt; switch(room.suddenDeath.state){case'idle':room.suddenDeath.shrinkTimer-=dt;if(room.suddenDeath.shrinkTimer<=0){if(room.shrinkBounds.left<room.shrinkBounds.right||room.shrinkBounds.top<room.shrinkBounds.bottom){room.suddenDeath.state='warning';room.suddenDeath.warningTimer=SHRINK_WARNING_DURATION;}} break; case'warning':room.suddenDeath.warningTimer-=dt;if(room.suddenDeath.warningTimer<=0){shrinkArena(room);room.suddenDeath.state='idle';room.suddenDeath.shrinkTimer=SHRINK_INTERVAL;} break; } }
function shrinkArena(room) { if (room.shrinkBounds.left>=room.shrinkBounds.right&&room.shrinkBounds.top>=room.shrinkBounds.bottom)return; const wall=TILE.WALL; switch(room.shrinkSide){ case 0:if(room.shrinkBounds.top<=room.shrinkBounds.bottom){for(let x=room.shrinkBounds.left;x<=room.shrinkBounds.right;x++)room.map[room.shrinkBounds.top][x]=wall;room.shrinkBounds.top++;} break; case 1:if(room.shrinkBounds.right>=room.shrinkBounds.left){for(let y=room.shrinkBounds.top;y<=room.shrinkBounds.bottom;y++)room.map[y][room.shrinkBounds.right]=wall;room.shrinkBounds.right--;} break; case 2:if(room.shrinkBounds.bottom>=room.shrinkBounds.top){for(let x=room.shrinkBounds.left;x<=room.shrinkBounds.right;x++)room.map[room.shrinkBounds.bottom][x]=wall;room.shrinkBounds.bottom--;} break; case 3:if(room.shrinkBounds.left<=room.shrinkBounds.right){for(let y=room.shrinkBounds.top;y<=room.shrinkBounds.bottom;y++)room.map[y][room.shrinkBounds.left]=wall;room.shrinkBounds.left++;} break; } room.shrinkSide=(room.shrinkSide+1)%4; room.players.forEach(p=>{if(p.lives<=0)return;const pTileX=Math.floor((p.x+p.width/2)/TILE_SIZE);const pTileY=Math.floor((p.y+p.height/2)/TILE_SIZE);if(room.map[pTileY][pTileX]===TILE.WALL)p.lives=0;}); }

function updateHazards(dt, room) { if(room.helicopterHazard.enabled)updateHelicopter(dt,room); if(room.submarineHazard.enabled)updateSubmarine(dt,room); if(room.gorillaHazard.enabled)updateGorilla(dt,room); if(room.ufoHazard.enabled)updateUFO(dt,room); if(room.clawHazard.enabled)updateClaw(dt,room); }
function updateHelicopter(dt,room){const h=room.helicopterHazard;if(!h.active){h.nextAttackTimer-=dt;if(h.nextAttackTimer<=0){h.active=true;h.warningTimer=h.warningDuration;h.travelTimer=0;h.progress=0;h.isVertical=Math.random()<0.5;h.line=h.isVertical?Math.floor(Math.random()*(MAP_COLS-4))+2:Math.floor(Math.random()*(MAP_ROWS-4))+2;h.dropPoints=[];for(let i=0;i<2;i++)h.dropPoints.push({atProgress:0.2+(i*0.3)+Math.random()*0.2,dropped:false});}}else{if(h.warningTimer>0)h.warningTimer-=dt;else{h.travelTimer+=dt;h.progress=h.travelTimer/h.travelDuration;h.dropPoints.forEach(d=>{if(h.progress>=d.atProgress&&!d.dropped){const pathSize=h.isVertical?MAP_ROWS:MAP_COLS;const crossPos=Math.floor(d.atProgress*pathSize);const bombX=h.isVertical?h.line:crossPos;const bombY=h.isVertical?crossPos:h.line;if(room.map[bombY]&&room.map[bombY][bombX]!==TILE.WALL)room.bombs.push(new Bomb(bombX,bombY,2,null,{}));d.dropped=true;}});if(h.progress>=1){h.active=false;h.nextAttackTimer=10000+Math.random()*5000;}}}}
function updateSubmarine(dt,room){const s=room.submarineHazard;if(s.state==='inactive'){s.nextAttackTimer-=dt;if(s.nextAttackTimer<=0){const x=Math.floor(Math.random()*(MAP_COLS-3))+1;const y=Math.floor(Math.random()*(MAP_ROWS-3))+1;s.holeX=x;s.holeY=y;s.originalTiles=[];for(let j=0;j<2;j++){for(let i=0;i<2;i++){s.originalTiles.push(room.map[y+j][x+i]);}}s.state='warning';s.timer=1500;}}else{s.timer-=dt;if(s.state==='targeting'){const dur=1200;s.targetAnimProgress=Math.min(1,(dur-s.timer)/dur);} if(s.timer<=0){switch(s.state){case'warning':for(let j=0;j<2;j++){for(let i=0;i<2;i++)room.map[s.holeY+j][s.holeX+i]=TILE.WATER;}s.state='emerging';s.timer=1500;break;case'emerging':s.targetX=Math.floor(Math.random()*(MAP_COLS-3));s.targetY=Math.floor(Math.random()*(MAP_ROWS-3));s.targetAnimProgress=0;s.state='targeting';s.timer=1200;break;case'targeting':const startX=(s.holeX+1)*TILE_SIZE;const startY=(s.holeY+1)*TILE_SIZE;room.flyingMissiles.push(new FlyingMissile(startX,startY,s.targetX,s.targetY));s.state='submerging';s.timer=2000;break;case'submerging':if(s.originalTiles.length===4){for(let j=0;j<2;j++){for(let i=0;i<2;i++)room.map[s.holeY+j][s.holeX+i]=s.originalTiles[j*2+i];}}s.state='inactive';s.nextAttackTimer=12000+Math.random()*5000;break;}}}}
function updateGorilla(dt,room){const g=room.gorillaHazard;if(g.state==='inactive'){g.nextAttackTimer-=dt;if(g.nextAttackTimer<=0){g.state='warning';g.timer=2000;g.position=Math.floor(Math.random()*4);g.targets=[];let attempts=0;while(g.targets.length<3&&attempts<100){const x=Math.floor(Math.random()*(MAP_COLS-2))+1;const y=Math.floor(Math.random()*(MAP_ROWS-2))+1;if(room.map[y][x]===TILE.GROUND&&!g.targets.some(t=>t.x===x&&t.y===y))g.targets.push({x,y});attempts++;}if(g.targets.length===0){g.state='inactive';g.nextAttackTimer=2000;}}}else{g.timer-=dt;if(g.timer<=0){switch(g.state){case'warning':g.state='preparing';g.timer=500;break;case'preparing':g.state='throwing';g.timer=1000;const GORILLA_GUTTER_WIDTH=64;const canvasWidth=MAP_COLS*TILE_SIZE+(g.enabled?GORILLA_GUTTER_WIDTH*2:0);const canvasHeight=MAP_ROWS*TILE_SIZE+80;const gorillaSpriteSize=TILE_SIZE*2;const visFactor=2/3;let gCanvasX=0,gCanvasY=0;switch(g.position){case 0:gCanvasX=canvasWidth/2;gCanvasY=(40-gorillaSpriteSize*visFactor)+24;break;case 1:gCanvasX=(canvasWidth-GORILLA_GUTTER_WIDTH-gorillaSpriteSize*(1-visFactor))+48;gCanvasY=canvasHeight/2;break;case 2:gCanvasX=canvasWidth/2;gCanvasY=(canvasHeight-40-gorillaSpriteSize*(1-visFactor))+24;break;case 3:gCanvasX=(GORILLA_GUTTER_WIDTH-gorillaSpriteSize*visFactor)+16;gCanvasY=canvasHeight/2;break;}const startX=gCanvasX-(g.enabled?GORILLA_GUTTER_WIDTH:0);const startY=gCanvasY-40;g.targets.forEach(t=>{room.flyingBarrels.push(new FlyingBarrel(startX,startY,t.x,t.y));});g.targets=[];break;case'throwing':g.state='inactive';g.nextAttackTimer=12000+Math.random()*5000;break;}}}}
function updateUFO(dt,room){const u=room.ufoHazard;if(u.state==='inactive'){u.nextAttackTimer-=dt;if(u.nextAttackTimer<=0){let found=false;for(let i=0;i<50;i++){const x=Math.floor(Math.random()*(MAP_COLS-6));const y=Math.floor(Math.random()*(MAP_ROWS-6));if(room.map[y][x]!==TILE.WALL){u.targetX=x;u.targetY=y;found=true;break;}}if(found){u.state='warning';u.timer=2500;}else{u.nextAttackTimer=2000;}}}else{u.timer-=dt;if(u.timer<=0){switch(u.state){case'warning':u.state='firing';u.timer=800;const tBounds={left:u.targetX*TILE_SIZE,right:(u.targetX+6)*TILE_SIZE,top:u.targetY*TILE_SIZE,bottom:(u.targetY+6)*TILE_SIZE};room.players.forEach(p=>{if(p.lives<=0)return;const pBounds={left:p.x,right:p.x+p.width,top:p.y,bottom:p.y+p.height};if(pBounds.left<tBounds.right&&pBounds.right>tBounds.left&&pBounds.top<tBounds.bottom&&pBounds.bottom>tBounds.top)p.isScrambled=true;p.scrambleTimer=4000;});break;case'firing':u.state='inactive';u.nextAttackTimer=13000+Math.random()*6000;break;}}}}
function updateClaw(dt,room){const c=room.clawHazard;if(c.state==='inactive'){c.nextAttackTimer-=dt;if(c.nextAttackTimer<=0){const availableBombs=room.bombs.filter(b=>!b.isThrown);if(availableBombs.length>0){const targetBomb=availableBombs[Math.floor(Math.random()*availableBombs.length)];let destX=0,destY=0,attempts=0,found=false;while(attempts<50&&!found){destX=Math.floor(Math.random()*(MAP_COLS-2))+1;destY=Math.floor(Math.random()*(MAP_ROWS-2))+1;if(room.map[destY][destX]===TILE.GROUND)found=true;attempts++;}if(found){c.targetBombId=targetBomb.id;c.destTileX=destX;c.destTileY=destY;c.state='targeting';c.timer=1500;}else{c.nextAttackTimer=3000;}}else{c.nextAttackTimer=3000;}}}else{c.timer-=dt;const bomb=room.bombs.find(b=>b.id===c.targetBombId);if(c.state==='moving'){const dur=4000;c.progress=Math.min(1,(dur-c.timer)/dur);if(!bomb){c.state='inactive';c.nextAttackTimer=5000;c.targetBombId=null;return;}const startX=bomb.tileX*TILE_SIZE;const startY=bomb.tileY*TILE_SIZE;const endX=c.destTileX*TILE_SIZE;const endY=c.destTileY*TILE_SIZE;const p=c.progress;const travelHeight=4*TILE_SIZE;let currentX=startX,currentY=startY;if(p<0.25){currentY=startY-(p/0.25)*travelHeight;}else if(p<0.75){currentY=startY-travelHeight;currentX=startX+((p-0.25)/0.5)*(endX-startX);}else{currentY=startY-travelHeight+((p-0.75)/0.25)*travelHeight;currentX=endX;}bomb.x=currentX;bomb.y=currentY;}if(c.timer<=0){switch(c.state){case'targeting':c.state='moving';c.timer=4000;if(bomb)bomb.isThrown=true;else{c.state='inactive';c.nextAttackTimer=3000;}break;case'moving':if(bomb){bomb.isThrown=false;bomb.tileX=c.destTileX;bomb.tileY=c.destTileY;}c.state='inactive';c.nextAttackTimer=10000+Math.random()*5000;c.targetBombId=null;break;}}}}