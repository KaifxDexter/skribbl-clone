const express = require('express');
const http = require('http');
const { Server } = require('socket.io');
const cors = require('cors');
const { getRandomWords } = require('./words');

const app = express();
app.use(cors());

// Basic Levenshtein distance for "close guess" detection
const stringSimilarity = (str1, str2) => {
    let s1 = str1.toLowerCase();
    let s2 = str2.toLowerCase();
    // If length diff > 2, not close.
    if (Math.abs(s1.length - s2.length) > 2) return false;
    
    let diffs = 0;
    const minLen = Math.min(s1.length, s2.length);
    for(let i=0; i < minLen; i++) {
        if(s1[i] !== s2[i]) diffs++;
    }
    return diffs <= 2;
};

const server = http.createServer(app);

const io = new Server(server, {
    cors: {
        origin: "*", // Allow any frontend domain to connect in production
        methods: ["GET", "POST"]
    }
});

// --- Game State ---
// Map of roomId => roomState
const rooms = new Map();

const getOrCreateRoom = (roomId) => {
    if (!rooms.has(roomId)) {
        rooms.set(roomId, {
            id: roomId,
            ownerId: null,
            settings: {
                players: 8,
                drawTime: 80,
                rounds: 3,
                wordCount: 3,
                hints: 2,
                customWords: '',
                useCustomWordsOnly: false
            },
            players: [], // { id, username, score }
            currentDrawerIndex: -1,
            currentWord: '',
            status: 'waiting', // waiting, playing, finished
            round: 0,
            timer: null,
            timeRemaining: 0,
            drawingData: [] // Store drawing strokes
        });
    }
    return rooms.get(roomId);
};

const getRoomBySocketId = (socketId) => {
    for (const [roomId, room] of rooms.entries()) {
        if (room.players.some(p => p.id === socketId)) {
            return room;
        }
    }
    return null;
};

// --- Sanitization for Client ---
const getSanitizedRoom = (room) => {
    const { timer, ...sanitizedRoom } = room;
    return sanitizedRoom;
};

// --- Game Loop Logic ---
const startRound = (roomId) => {
    const room = rooms.get(roomId);
    if (!room) return;

    if (room.currentDrawerIndex >= room.players.length - 1) {
        room.currentDrawerIndex = 0;
        room.round++;
    } else {
        room.currentDrawerIndex++;
    }

    if (room.round > room.settings.rounds) {
        endGame(roomId);
        return;
    }

    room.status = 'selecting_word';
    room.drawingData = []; // Clear canvas for new turn
    io.to(roomId).emit('on_clear_canvas');
    
    const drawer = room.players[room.currentDrawerIndex];
    
    // Reset "guessed correctly" and turnScore status for all players except drawer
    room.players.forEach(p => {
        p.hasGuessed = false;
        p.turnScore = 0;
    });

    const words = getRandomWords(room.settings.wordCount || 3);
    
    io.to(roomId).emit('round_started', {
        drawerId: drawer.id,
        drawerName: drawer.username,
        round: room.round,
        maxRounds: room.settings.rounds
    });

    io.to(drawer.id).emit('select_word', words);

    // Give drawer 10 seconds to choose
    room.timeRemaining = 10;
    io.to(roomId).emit('timer_update', room.timeRemaining);

    if (room.timer) clearInterval(room.timer);
    room.timer = setInterval(() => {
        room.timeRemaining--;
        io.to(roomId).emit('timer_update', room.timeRemaining);
        
        if (room.timeRemaining <= 0) {
            clearInterval(room.timer);
            // Auto-select word if they didn't choose
            startDrawingPhase(roomId, words[0]);
        }
    }, 1000);
};

const startDrawingPhase = (roomId, word) => {
    const room = rooms.get(roomId);
    if (!room) return;

    room.currentWord = word;
    room.status = 'playing';
    
    if (room.timer) clearInterval(room.timer);

    const drawer = room.players[room.currentDrawerIndex];

    io.to(roomId).emit('drawing_started', {
        wordLength: word.length, // Send hint length to guessers
        drawerId: drawer.id
    });
    
    // Only send the actual word to the drawer
    io.to(drawer.id).emit('your_word', word);

    // use drawTime from settings
    room.timeRemaining = room.settings.drawTime;
    io.to(roomId).emit('timer_update', room.timeRemaining);

    room.timer = setInterval(() => {
        room.timeRemaining--;
        io.to(roomId).emit('timer_update', room.timeRemaining);
        
        if (room.timeRemaining <= 0) {
            clearInterval(room.timer);
            endTurn(roomId, 'Time is up!');
        }
    }, 1000);
};

const endTurn = (roomId, reason) => {
    const room = rooms.get(roomId);
    if (!room) return;
    
    if (room.timer) {
        clearInterval(room.timer);
        room.timer = null;
    }
    
    room.status = 'finished_turn';

    io.to(roomId).emit('turn_ended', {
        word: room.currentWord,
        reason: reason,
        players: room.players.map(p => ({
            id: p.id,
            username: p.username,
            turnScore: p.turnScore || 0,
            score: p.score
        }))
    });

    // Wait 5 seconds before starting next round
    setTimeout(() => {
        startRound(roomId);
    }, 5000);
};

const endGame = (roomId) => {
    const room = rooms.get(roomId);
    if (!room) return;
    
    if (room.timer) clearInterval(room.timer);
    room.status = 'finished';
    
    // Sort players by score
    const sortedPlayers = [...room.players].sort((a, b) => b.score - a.score);
    
    io.to(roomId).emit('game_ended', sortedPlayers);
    
    // Game over screen will stay indefinitely until Host clicks Play Again or players leave
};
// ------------------

io.on('connection', (socket) => {
    console.log(`User connected: ${socket.id}`);

    socket.on('join_room', ({ roomId, username, avatar }) => {
        socket.join(roomId);
        const room = getOrCreateRoom(roomId);
        
        // Ensure default avatar structure if missing
        const playerAvatar = avatar || { color: 0, eyes: 0, mouth: 0 };

        // Assign owner if first
        if (room.players.length === 0) {
            room.ownerId = socket.id;
        }

        // Add player
        const newPlayer = { id: socket.id, username, score: 0, turnScore: 0, avatar: playerAvatar };
        room.players.push(newPlayer);

        console.log(`User ${username} (${socket.id}) joined room: ${roomId}`);
        
        // Send current room state to the newly joined user
        socket.emit('room_state', getSanitizedRoom(room));

        // Notify others in the room
        socket.to(roomId).emit('user_joined', newPlayer);
        
        // Broadcast updated player list
        io.to(roomId).emit('players_update', room.players);
    });

    // Handle starting the game manually
    socket.on('start_game', (roomId) => {
        const room = rooms.get(roomId);
        if (room && room.status === 'waiting' && room.players.length > 1 && room.ownerId === socket.id) {
            startRound(roomId);
        }
    });

    // Handle settings update
    socket.on('update_settings', ({ roomId, settings }) => {
        const room = rooms.get(roomId);
        if (room && room.status === 'waiting' && room.ownerId === socket.id) {
            room.settings = { ...room.settings, ...settings };
            io.to(roomId).emit('room_state', getSanitizedRoom(room));
        }
    });

    // Handle word selection from the drawer
    socket.on('word_selected', ({ roomId, word }) => {
        const room = rooms.get(roomId);
        if (room && room.status === 'selecting_word' && room.players[room.currentDrawerIndex].id === socket.id) {
            startDrawingPhase(roomId, word);
        }
    });

    // Reset loop
    socket.on('reset_room', (roomId) => {
        const room = rooms.get(roomId);
        if (room && room.status === 'finished' && room.ownerId === socket.id) {
            room.status = 'waiting';
            room.round = 0;
            room.currentDrawerIndex = -1;
            room.players.forEach(p => {p.score = 0; p.hasGuessed = false; p.turnScore = 0;});
            room.drawingData = [];
            io.to(roomId).emit('room_state', getSanitizedRoom(room));
        }
    });

    // Handle incoming drawing data and broadcast to room
    socket.on('draw', ({ roomId, drawData }) => {
        const room = rooms.get(roomId);
        if (room && room.status === 'playing' && room.players[room.currentDrawerIndex].id === socket.id) {
            room.drawingData.push(drawData);
            socket.to(roomId).emit('on_draw', drawData); // Broadcast to everyone EXCEPT the sender
        }
    });

    // Handle clearing canvas
    socket.on('clear_canvas', (roomId) => {
         const room = rooms.get(roomId);
         if (room && room.status === 'playing' && room.players[room.currentDrawerIndex].id === socket.id) {
             room.drawingData = [];
             io.to(roomId).emit('on_clear_canvas');
         }
    });

    // Handle filling canvas
    socket.on('fill_canvas', ({ roomId, color }) => {
         const room = rooms.get(roomId);
         if (room && room.status === 'playing' && room.players[room.currentDrawerIndex].id === socket.id) {
             // Treat fill as a massive rectangle covering the board
             const fillData = { type: 'fill', color };
             room.drawingData.push(fillData);
             io.to(roomId).emit('on_fill_canvas', color);
         }
    });

    socket.on('send_message', ({ roomId, text }) => {
        const room = rooms.get(roomId);
        if (!room) return;

        const player = room.players.find(p => p.id === socket.id);
        if (!player) return;

        const isDrawer = room.currentDrawerIndex !== -1 && room.players[room.currentDrawerIndex].id === socket.id;

        // Check guess if game is playing
        if (room.status === 'playing' && !isDrawer && !player.hasGuessed) {
            if (text.toLowerCase().trim() === room.currentWord.toLowerCase()) {
                // Correct guess!
                player.hasGuessed = true;
                
                // Calculate score based on time remaining (max 500 points)
                const scoreAward = Math.floor((room.timeRemaining / 60) * 500) + 100;
                player.score += scoreAward;
                player.turnScore = (player.turnScore || 0) + scoreAward;
                
                // Give drawer some points too
                room.players[room.currentDrawerIndex].score += 50;
                room.players[room.currentDrawerIndex].turnScore = (room.players[room.currentDrawerIndex].turnScore || 0) + 50;

                io.to(roomId).emit('receive_message', {
                    id: Date.now(),
                    username: 'System',
                    text: `${player.username} guessed the word!`,
                    isSystemData: true,
                    isSuccess: true
                });
                
                io.to(roomId).emit('players_update', room.players);

                // Check if everyone has guessed
                const allGuessersGuessed = room.players.every((p, index) => 
                    index === room.currentDrawerIndex || p.hasGuessed
                );

                if (allGuessersGuessed) {
                    endTurn(roomId, 'Everyone guessed the word!');
                }
                
                return; // Do not broadcast the correct answer
            } else if (room.currentWord && stringSimilarity(text, room.currentWord)) {
                 // Close guess notification to sender only
                 socket.emit('receive_message', {
                     id: Date.now(),
                     username: 'System',
                     text: `'${text}' is close!`,
                     isSystemData: true,
                     isWarning: true
                 });
            }
        }

        // Anti-Cheat: Prevent drawer from leaking the word
        if (room.status === 'playing' && isDrawer && room.currentWord) {
            if (text.toLowerCase().includes(room.currentWord.toLowerCase()) || stringSimilarity(text, room.currentWord)) {
                socket.emit('receive_message', {
                    id: Date.now(),
                    username: 'System',
                    text: 'You cannot type the word or a close variation!',
                    isSystemData: true,
                    isWarning: true
                });
                return; // Block the message from being sent
            }
        }

        // Broadcast regular message
        io.to(roomId).emit('receive_message', {
            id: Date.now(),
            playerId: player.id,
            username: player.username,
            text
        });
    });

    socket.on('disconnect', () => {
        console.log(`User disconnected: ${socket.id}`);
        const room = getRoomBySocketId(socket.id);
        
        if (room) {
            // Remove player
            room.players = room.players.filter(p => p.id !== socket.id);
            console.log(`Removed ${socket.id} from room ${room.id}`);

            if (room.players.length > 0 && room.ownerId === socket.id) {
                room.ownerId = room.players[0].id;
                io.to(room.id).emit('receive_message', {
                    id: Date.now(),
                    username: 'System',
                    text: `${room.players[0].username} is now the room owner!`,
                    isSystemData: true,
                    isWarning: true
                });
                io.to(room.id).emit('room_state', getSanitizedRoom(room)); // broadcast new owner
            }

            io.to(room.id).emit('user_left', socket.id);
            io.to(room.id).emit('players_update', room.players);

            // Clean up empty rooms
            if (room.players.length === 0) {
                if (room.timer) clearInterval(room.timer);
                rooms.delete(room.id);
                console.log(`Deleted empty room ${room.id}`);
            } else if (room.status === 'playing' && room.currentDrawerIndex < room.players.length) {
                // If the drawer left, end the turn immediately
                if (room.currentDrawerIndex === room.players.findIndex(p => p.id === socket.id)) {
                    endTurn(room.id, 'Drawer left the game!');
                } else {
                    // Re-check if everyone else has guessed
                    const allGuessersGuessed = room.players.every((p, index) => 
                        index === room.currentDrawerIndex || p.hasGuessed
                    );
                    if (allGuessersGuessed && room.players.length > 1) {
                        endTurn(room.id, 'Everyone guessed the word!');
                    }
                }
            }
        }
    });
});

const PORT = process.env.PORT || 3001;
server.listen(PORT, () => {
    console.log(`Server listening on port ${PORT}`);
});
