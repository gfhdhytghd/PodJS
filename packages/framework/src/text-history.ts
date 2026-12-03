type EditKind="insert"|"delete"|"replace";
interface Edit {kind:EditKind;beforeStart:number;beforeEnd:number;afterStart:number;afterEnd:number;at:number}

/** Bounded text snapshot history with adjacent-edit grouping. */
export class TextHistory {
  private readonly undoStack:string[]=[];
  private readonly redoStack:string[]=[];
  private bytes=0;
  private lastEdit:Edit|undefined;
  value:string;

  constructor(initial:string,private readonly now=Date.now,private readonly capacity=200,
    private readonly groupDelayMs=500,private readonly byteLimit=Infinity){
    if(capacity<1||groupDelayMs<0||!(byteLimit>=0))throw new RangeError("Invalid history limits");
    this.value=initial;
  }
  get canUndo(){return this.undoStack.length>0;}
  get canRedo(){return this.redoStack.length>0;}
  private push(stack:string[],other:string[],value:string){
    stack.push(value);
    this.bytes+=2*value.length;
    if(stack.length>this.capacity)this.bytes-=2*stack.shift()!.length;
    // Preserve the nearest step even when a single snapshot exceeds the budget.
    while(this.bytes>this.byteLimit&&(other.length||stack.length>1)){
      const old=(other.length?other:stack).shift()!;
      this.bytes-=2*old.length;
    }
  }
  private pop(stack:string[]){
    const value=stack.pop();
    if(value!==undefined)this.bytes-=2*value.length;
    return value;
  }
  record(next:string){
    if(next===this.value)return this.value;
    const edit=between(this.value,next,this.now());
    for(const value of this.redoStack)this.bytes-=2*value.length;
    this.redoStack.length=0;
    if(!this.lastEdit||!canGroup(this.lastEdit,edit,this.groupDelayMs)){
      this.push(this.undoStack,this.redoStack,this.value);
    }
    this.value=next;
    this.lastEdit=edit;
    return next;
  }
  undo(){
    const previous=this.pop(this.undoStack);
    if(previous===undefined)return this.value;
    this.push(this.redoStack,this.undoStack,this.value);
    this.value=previous;
    this.lastEdit=undefined;
    return previous;
  }
  redo(){
    const next=this.pop(this.redoStack);
    if(next===undefined)return this.value;
    this.push(this.undoStack,this.redoStack,this.value);
    this.value=next;
    this.lastEdit=undefined;
    return next;
  }
}

function between(before:string,after:string,at:number):Edit{
  let prefix=0;
  while(prefix<Math.min(before.length,after.length)&&before[prefix]===after[prefix])prefix++;
  let suffix=0;
  while(suffix<Math.min(before.length,after.length)-prefix&&before[before.length-1-suffix]===after[after.length-1-suffix])suffix++;
  const beforeEnd=before.length-suffix,afterEnd=after.length-suffix;
  const removed=beforeEnd-prefix,inserted=afterEnd-prefix;
  const kind:EditKind=removed===0&&inserted>0?"insert":removed>0&&inserted===0?"delete":"replace";
  return {kind,beforeStart:prefix,beforeEnd,afterStart:prefix,afterEnd,at};
}
function canGroup(previous:Edit,next:Edit,delay:number){
  if(previous.kind!==next.kind||next.at-previous.at>delay)return false;
  return next.beforeStart<=previous.afterEnd&&next.beforeEnd>=previous.afterStart;
}
