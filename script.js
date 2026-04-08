// --- Initial Setup & Web Audio API ---
const videoElement = document.getElementsByClassName('input_video')[0];
const canvasElement = document.getElementsByClassName('output_canvas')[0];
const canvasCtx = canvasElement.getContext('2d');

let audioCtx = null;
const startScreen = document.getElementById('start-screen');
const startBtn = document.getElementById('start-btn');
const loadingScreen = document.getElementById('loading');

startBtn.addEventListener('click', () => {
    // Initialize Web Audio API safely on user interaction
    audioCtx = new (window.AudioContext || window.webkitAudioContext)();
    startScreen.classList.add('hidden');
    loadingScreen.classList.remove('hidden');
    startCamera();
});

// Sound generators using Mathematical Synthesis (No files needed!)
function playSnapSound() {
    if(!audioCtx || audioCtx.state !== 'running') return;
    const osc = audioCtx.createOscillator();
    const gainNode = audioCtx.createGain();
    osc.connect(gainNode);
    gainNode.connect(audioCtx.destination);
    
    // Snapping sound is a very rapid drop in high frequency (like a click)
    osc.type = 'triangle';
    osc.frequency.setValueAtTime(800, audioCtx.currentTime);
    osc.frequency.exponentialRampToValueAtTime(100, audioCtx.currentTime + 0.05);
    
    // Quick fade out
    gainNode.gain.setValueAtTime(1, audioCtx.currentTime);
    gainNode.gain.exponentialRampToValueAtTime(0.01, audioCtx.currentTime + 0.05);
    
    osc.start(audioCtx.currentTime);
    osc.stop(audioCtx.currentTime + 0.05);
}

function playBreakSound() {
    if(!audioCtx || audioCtx.state !== 'running') return;
    const osc = audioCtx.createOscillator();
    const gainNode = audioCtx.createGain();
    osc.connect(gainNode);
    gainNode.connect(audioCtx.destination);
    
    // Heavier, lower thwack for an elastic snapping (deep snap)
    osc.type = 'square';
    osc.frequency.setValueAtTime(150, audioCtx.currentTime);
    osc.frequency.exponentialRampToValueAtTime(30, audioCtx.currentTime + 0.1);
    
    // Fade out slightly longer
    gainNode.gain.setValueAtTime(0.8, audioCtx.currentTime);
    gainNode.gain.exponentialRampToValueAtTime(0.01, audioCtx.currentTime + 0.1);
    
    osc.start(audioCtx.currentTime);
    osc.stop(audioCtx.currentTime + 0.1);
}

// --- Tracking State ---
let rawLandmarks = null;
let smoothHands = [];
const SMOOTHING = 0.3; // 0 (slow) to 1 (instant)

// Elastic physics variables
const FINGER_POINTS = [4, 8, 12, 16, 20]; // Thumb, Index, Middle, Ring, Pinky
// Track a break-state and cooldown for each finger pair independently
const elasticStates = FINGER_POINTS.map(() => ({ isBroken: false, cooldown: 0 }));
const MAX_STRETCH = 0.6; // Fraction of screen width where it breaks
const RECONNECT_STRETCH = 0.25; // Must bring fingers close to heal

// Snap gesture state (tracked separately for Left/Right hand if visible)
const snapStates = [
    { wasClosed: false, cooldown: 0 },
    { wasClosed: false, cooldown: 0 }
];

// --- Visual Effects & Particle Engine ---
let particles = [];
let ripples = [];

class Particle {
    constructor(x, y, color, vx, vy, life) {
        this.x = x; this.y = y;
        this.vx = vx; this.vy = vy;
        this.color = color;
        this.life = life; this.maxLife = life;
        this.size = Math.random() * 3 + 2;
    }
    update() {
        this.x += this.vx; this.y += this.vy;
        this.life--; // Particle dies slowly
        this.vy += 0.2; // Gravity
    }
    draw(ctx) {
        ctx.beginPath();
        // Shrink as it dies
        ctx.arc(this.x, this.y, Math.max(0, this.size * (this.life/this.maxLife)), 0, Math.PI * 2);
        ctx.fillStyle = this.color;
        
        ctx.shadowBlur = 10;
        ctx.shadowColor = this.color;
        ctx.fill();
        ctx.shadowBlur = 0;
    }
}

class Ripple {
    constructor(x, y, color) {
        this.x = x; this.y = y;
        this.radius = 5;
        this.color = color;
        this.life = 25; this.maxLife = 25;
    }
    update() {
        this.radius += 8; // Burst outward rapidly
        this.life--;
    }
    draw(ctx) {
        ctx.beginPath();
        ctx.arc(this.x, this.y, this.radius, 0, Math.PI * 2);
        ctx.strokeStyle = `rgba(0, 255, 255, ${this.life / this.maxLife})`;
        ctx.lineWidth = 4;
        
        ctx.shadowBlur = 20;
        ctx.shadowColor = 'cyan';
        ctx.stroke();
        ctx.shadowBlur = 0;
    }
}

function spawnSparks(x, y, count) {
    for(let i=0; i<count; i++) {
        // Random explosion angles
        const angle = Math.random() * Math.PI * 2;
        const speed = Math.random() * 10 + 5;
        particles.push(new Particle(
            x, y, 
            '#0ff', // Cyan
            Math.cos(angle)*speed, 
            Math.sin(angle)*speed, 
            20 + Math.random()*15
        ));
    }
}

// --- The Frame Engine (60fps synced rendering) ---
function lerp(a, b, t) { return a + (b - a) * t; }
function getDist(p1, p2) { return Math.hypot(p2.x - p1.x, p2.y - p1.y); }

function renderLoop() {
    // 1. Maintain canvas resolution
    canvasElement.width = videoElement.videoWidth || 1280;
    canvasElement.height = videoElement.videoHeight || 720;
    const w = canvasElement.width;
    const h = canvasElement.height;

    canvasCtx.clearRect(0, 0, w, h);

    // 2. Draw active camera feed
    if(videoElement.readyState >= 2) {
        canvasCtx.drawImage(videoElement, 0, 0, w, h);
    }
    
    // Hide loading screen upon successful data
    if(rawLandmarks !== null && !loadingScreen.classList.contains('hidden')) {
        loadingScreen.classList.add('hidden');
    }

    // 3. Smooth the MediaPipe points
    if (rawLandmarks && rawLandmarks.length > 0) {
        // Init if empty to prevent errors
        if(smoothHands.length !== rawLandmarks.length) {
            smoothHands = rawLandmarks.map(hand => hand.map(lm => ({x: lm.x*w, y: lm.y*h})));
        } else {
            // Apply Linear Interpolation
            for(let i=0; i<rawLandmarks.length; i++) {
                for(let j=0; j<21; j++) {
                    const tX = rawLandmarks[i][j].x * w;
                    const tY = rawLandmarks[i][j].y * h;
                    smoothHands[i][j].x = lerp(smoothHands[i][j].x, tX, SMOOTHING);
                    smoothHands[i][j].y = lerp(smoothHands[i][j].y, tY, SMOOTHING);
                }
            }
        }
    } else {
        smoothHands = []; // No hands visible
    }

    // 4. Per-Hand Logic (Snap Gesture)
    for(let i=0; i<smoothHands.length; i++) {
        // We only check for the first 2 potential hands (left and right)
        if(i > 1) break; 
        
        const thumb = smoothHands[i][4];
        const middle = smoothHands[i][12]; // Tip of middle finger
        const dist = getDist(thumb, middle);
        
        const state = snapStates[i];
        if(state.cooldown > 0) state.cooldown--;
        
        // Count as "charging/closed" if within 5% of screen width
        const isClosed = dist < (w * 0.05); 

        if (isClosed && !state.wasClosed) {
            state.wasClosed = true; // Thumb and middle pressed together
        } else if (!isClosed && state.wasClosed) {
            // They separated rapidly!
            if (state.cooldown <= 0) {
                // IT'S A SNAP!
                playSnapSound();
                ripples.push(new Ripple(thumb.x, thumb.y, 'cyan'));
                spawnSparks(thumb.x, thumb.y, 15); // Tiny spark
                state.cooldown = 30; // Wait 0.5s before next snap allowed
            }
            state.wasClosed = false;
        }
    }

    // 5. Dual-Hand Interaction Router
    if (smoothHands.length >= 2) {
        processDualHandInteractions(w, h);
    }

    // 6. Output VFX
    for(let i=particles.length-1; i>=0; i--) {
        particles[i].update();
        particles[i].draw(canvasCtx);
        if(particles[i].life <= 0) particles.splice(i, 1);
    }

    for(let i=ripples.length-1; i>=0; i--) {
        ripples[i].update();
        ripples[i].draw(canvasCtx);
        if(ripples[i].life <= 0) ripples.splice(i, 1);
    }

    // Keep loop running
    requestAnimationFrame(renderLoop);
}

function processDualHandInteractions(w, h) {
    const h1 = smoothHands[0];
    const h2 = smoothHands[1];

    // Landmark 9 is the Knuckle/MCP of the Middle Finger (good center of palm)
    const palmDist = getDist(h1[9], h2[9]);
    const ORB_TRIGGER_ZONE = w * 0.35; // Inside 35% of screen width

    if(palmDist < ORB_TRIGGER_ZONE) {
        // --- ENERGY BALL ACTIVATED ---
        drawCinematicEnergyOrb(h1, h2, palmDist, ORB_TRIGGER_ZONE);
    } else {
        // --- MULTI-ELASTIC MODE ---
        for(let i=0; i<FINGER_POINTS.length; i++) {
            const idx = FINGER_POINTS[i];
            const p1 = h1[idx];
            const p2 = h2[idx];
            const dist = getDist(p1, p2);
            
            const state = elasticStates[i];
            if(state.cooldown > 0) state.cooldown--;

            // Break Logic
            if(!state.isBroken && dist > w * MAX_STRETCH) {
                state.isBroken = true;
                state.cooldown = 45; // Frames until connection allows retry
                playBreakSound();
                
                // Blast heavily in the mid-point
                const midX = (p1.x+p2.x)/2;
                const midY = (p1.y+p2.y)/2;
                spawnSparks(midX, midY, 30);
                ripples.push(new Ripple(midX, midY, 'cyan'));
            }

            // Heal/Reconnect Logic
            if(state.isBroken && state.cooldown <= 0 && dist < w * RECONNECT_STRETCH) {
                state.isBroken = false;
                playSnapSound();
                ripples.push(new Ripple((p1.x+p2.x)/2, (p1.y+p2.y)/2, 'magenta'));
            }

            // Render Thread
            if(!state.isBroken) {
                drawThinElasticLine(p1, p2, dist, w);
            }
        }
    }
}

function drawThinElasticLine(p1, p2, distance, screenW) {
    // Dynamic physics calculation based on stretch length
    let stretchRatio = Math.min(distance / (screenW * MAX_STRETCH), 1.0);
    const thickness = Math.max(0.5, 3 - (stretchRatio * 2.5)); // Very thin, breaks near 0.5px
    const opacity = Math.max(0.1, 1.0 - stretchRatio * 0.8);
    const sagAmount = Math.max(0, 40 - (distance * 0.15)); // Less sag than the big thick band

    canvasCtx.beginPath();
    canvasCtx.moveTo(p1.x, p1.y);
    canvasCtx.quadraticCurveTo((p1.x+p2.x)/2, ((p1.y+p2.y)/2) + sagAmount, p2.x, p2.y);
    
    // Aesthetic Styling
    canvasCtx.strokeStyle = `rgba(0, 255, 255, ${opacity})`;
    canvasCtx.lineWidth = thickness;
    canvasCtx.shadowBlur = 8;
    canvasCtx.shadowColor = '#0ff';
    canvasCtx.lineCap = 'round';
    canvasCtx.stroke();
    
    // Add tiny nodes at fingertips to anchor the connections cleanly
    canvasCtx.fillStyle = 'rgba(255, 255, 255, 0.8)';
    canvasCtx.beginPath(); canvasCtx.arc(p1.x, p1.y, 2, 0, Math.PI*2); canvasCtx.fill();
    canvasCtx.beginPath(); canvasCtx.arc(p2.x, p2.y, 2, 0, Math.PI*2); canvasCtx.fill();
    
    // Clean up
    canvasCtx.shadowBlur = 0; 
}

// Global rotation increment for the orb
let orbRotation = 0;

function drawCinematicEnergyOrb(h1, h2, dist, triggerMax) {
    const cx = (h1[9].x + h2[9].x) / 2;
    const cy = (h1[9].y + h2[9].y) / 2;
    
    // Scale intensity based on how close palms are. (1.0 = touching)
    const intensity = 1.0 - (dist / triggerMax);
    const baseRadius = 30 + (intensity * 120);

    // React to hand rotation: Angle between the two wrists
    const angle = Math.atan2(h2[0].y - h1[0].y, h2[0].x - h1[0].x);
    
    // Orb naturally spins, but accelerates when pushed closer
    orbRotation += 0.04 + (intensity * 0.1); 

    // ---- Orb Rendering ----
    canvasCtx.save();
    canvasCtx.translate(cx, cy);
    // Orient the graphics plane so 0 degrees points from wrist to wrist
    canvasCtx.rotate(angle); 

    // 1. The Core Sphere (Radial Gradient)
    const grd = canvasCtx.createRadialGradient(0, 0, 0, 0, 0, baseRadius);
    grd.addColorStop(0, "rgba(255, 255, 255, 1)");        // Hot white core
    grd.addColorStop(0.2, "rgba(0, 255, 255, 0.9)");      // Cyan inner shell
    grd.addColorStop(0.6, `rgba(138, 43, 226, ${0.4 + intensity*0.5})`); // Violet aura mid
    grd.addColorStop(1, "rgba(138, 43, 226, 0)");         // Fading edge

    canvasCtx.beginPath();
    canvasCtx.arc(0, 0, baseRadius, 0, Math.PI*2);
    canvasCtx.fillStyle = grd;
    canvasCtx.fill();

    // 2. Swirling Atomic/Energy Dark Rings
    // We add the independent orbRotation here to spin them over time
    canvasCtx.rotate(orbRotation);
    for(let i=0; i<3; i++) {
        canvasCtx.beginPath();
        // Ellipse to make it look 3D perspective
        canvasCtx.ellipse(0, 0, baseRadius * 1.3, baseRadius * 0.35, (Math.PI/3)*i, 0, Math.PI*2);
        
        canvasCtx.strokeStyle = `rgba(0, 255, 255, ${0.5 + intensity*0.4})`;
        canvasCtx.lineWidth = 1 + (intensity * 3);
        canvasCtx.shadowBlur = 10;
        canvasCtx.shadowColor = 'magenta';
        canvasCtx.stroke();
    }
    canvasCtx.shadowBlur = 0; // Clean up layer

    // 3. Bleeding Aura Particles (spawns outwards from center)
    // Spawn rate tied to intensity
    if(Math.random() < intensity + 0.1) {
        const pAngle = Math.random() * Math.PI * 2;
        // Pushes particles opposite direction occasionally
        particles.push(new Particle(
            cx + Math.cos(pAngle)*(baseRadius*0.3), 
            cy + Math.sin(pAngle)*(baseRadius*0.3), 
            '#8a2be2', // Violet particle
            (Math.random()-0.5)*12, 
            -Math.random()*12, // Float upwards slightly
            35
        ));
    }

    canvasCtx.restore();
    
    // 4. Optional "Jumper Cables" - Lightning arcs holding the ball
    if(Math.random() > 0.6 - (intensity*0.3)) { // Happens more frequently the closer they are
        drawLightningArc(h1[9], {x: cx, y: cy});
        drawLightningArc(h2[9], {x: cx, y: cy});
    }
}

function drawLightningArc(p1, p2) {
    canvasCtx.beginPath();
    canvasCtx.moveTo(p1.x, p1.y);
    
    // Zig zag mid-point slightly off center
    const midX = (p1.x + p2.x)/2 + (Math.random()-0.5)*50;
    const midY = (p1.y + p2.y)/2 + (Math.random()-0.5)*50;
    
    canvasCtx.lineTo(midX, midY);
    canvasCtx.lineTo(p2.x, p2.y);
    
    canvasCtx.strokeStyle = `rgba(0, 255, 255, ${Math.random()})`; // Flickering
    canvasCtx.lineWidth = 2;
    canvasCtx.shadowBlur = 15;
    canvasCtx.shadowColor = 'white';
    canvasCtx.stroke();
    canvasCtx.shadowBlur = 0;
}

// --- MediaPipe Initialization ---
function startCamera() {
    const hands = new Hands({
        locateFile: (file) => `https://cdn.jsdelivr.net/npm/@mediapipe/hands/${file}`
    });

    hands.setOptions({
        maxNumHands: 2,
        modelComplexity: 1, // Balanced performance
        minDetectionConfidence: 0.7,
        minTrackingConfidence: 0.7
    });

    // Instead of drawing here, we just save the AI data output
    hands.onResults((results) => {
        rawLandmarks = results.multiHandLandmarks || [];
    });

    // Booting up the hardware camera
    const camera = new Camera(videoElement, {
        onFrame: async () => {
            // Push frames up to the ML Model
            await hands.send({image: videoElement});
        },
        width: 1280,
        height: 720
    });

    camera.start();
    
    // Kick off the rendering synced 60FPS loop!
    requestAnimationFrame(renderLoop);
}
